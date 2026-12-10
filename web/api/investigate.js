// The investigator's relay: one stateless Vercel Function (Node.js runtime,
// Web-standard Request and Response). The page runs the investigation loop and
// every tool itself; this function only adds the API key, sends one Messages
// request to Claude with streaming, and streams the result back as NDJSON.
//
// It pins the model, the system prompt, the tool definitions, the effort and
// max_tokens (src/investigator-spec.js) and ignores any value a client sends
// for them. A client sends only {messages}, or {probe: true} to ask whether
// the relay is switched on.
//
// Protections, in order:
//   - POST only, JSON only, from this site's own pages (Origin / Sec-Fetch-Site).
//   - A kill switch: INVESTIGATOR_ENABLED must be "1" and ANTHROPIC_API_KEY set,
//     otherwise every request gets a calm 503 "not available" (a probe gets 200
//     {status: "unavailable"}) and the model is never called.
//   - Caps: body size, number of messages, assistant turns (MAX_TURNS), text sizes.
//   - Message shapes: alternating roles, and only the block types this feature uses.
//   - Rate limits per IP and per instance (hour and day). These are BEST EFFORT:
//     they live in this instance's memory, so they reset when the instance is
//     recycled and are not shared between instances. The hard backstop is the
//     spend limit set on the API key in the Claude Console.
// It never logs message contents or the key, and its error bodies are short.
//
// Response: application/x-ndjson, one JSON object per line:
//   {"t":"block","index":0,"type":"tool_use","name":"trace"}   a content block started
//   {"t":"text","index":1,"text":"..."}                          text as it streams
//   {"t":"message","message":{id, model, content, stop_reason, stop_details, usage}}
//   {"t":"error","kind":"rate_limited"|"overloaded"|"network"|"bad_output"|"upstream"|"unavailable"}
// A refusal is a message with stop_reason "refusal", not an error.

import { DEFAULT_MODEL, EFFORT, MAX_TOKENS, MAX_TURNS, BETAS, TOOLS, TOOL_NAMES, SYSTEM_PROMPT, TOOL_RESULT_CHARS } from '../src/investigator-spec.js';

export const LIMITS = {
  maxBodyBytes: 600_000,
  maxMessages: 2 * MAX_TURNS + 1,
  maxBlocks: 24, // content blocks in one message
  maxUserText: 4000, // characters in one text block from the visitor or the page
  maxToolResult: TOOL_RESULT_CHARS + 1000,
  perIp: { n: 40, windowMs: 10 * 60_000 }, // model requests: an investigation uses up to MAX_TURNS
  perHour: 400, // model requests per instance
  perDay: 2000,
};

const ASSISTANT_BLOCKS = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'fallback']);
const USER_BLOCKS = new Set(['text', 'tool_result']);
const HOUR = 3600_000, DAY = 24 * HOUR;

function reply(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  });
}

/** True when the request comes from a page on this site (best effort: a non-browser client can send any header). */
export function sameOrigin(request) {
  const site = request.headers.get('sec-fetch-site');
  const origin = request.headers.get('origin');
  if (site && site !== 'same-origin') return false;
  if (!origin) return site === 'same-origin';
  const url = new URL(request.url);
  const allowed = new Set([url.origin]);
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  if (host) {
    allowed.add(`${url.protocol}//${host}`);
    allowed.add(`${request.headers.get('x-forwarded-proto') ?? 'https'}://${host}`);
  }
  return allowed.has(origin);
}

const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

/** Index of the last fallback block, or -1. Blocks before it of these types are not replayed (the page drops them). */
const lastFallback = (content) => content.findLastIndex((b) => b.type === 'fallback');

/**
 * Checks the shape of a conversation. Returns null when it is fine, else a short reason.
 * Assistant blocks are the model's own output replayed unchanged, so their extra fields are
 * allowed; user blocks may carry only the fields this feature sends.
 */
export function checkMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return 'messages must be a non-empty list';
  if (messages.length > LIMITS.maxMessages) return 'too many messages';
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!isObj(m) || Object.keys(m).some((k) => k !== 'role' && k !== 'content')) return `message ${i}: only role and content are allowed`;
    const want = i % 2 === 0 ? 'user' : 'assistant';
    if (m.role !== want) return `message ${i}: role must be ${want}`;
    if (want === 'user' && typeof m.content === 'string') {
      if (i !== 0 || !m.content.trim() || m.content.length > LIMITS.maxUserText) return `message ${i}: bad text`;
      continue;
    }
    if (!Array.isArray(m.content) || m.content.length === 0 || m.content.length > LIMITS.maxBlocks) return `message ${i}: content must be a list of 1 to ${LIMITS.maxBlocks} blocks`;
    for (const b of m.content) {
      const why = want === 'user' ? checkUserBlock(b) : checkAssistantBlock(b);
      if (why) return `message ${i}: ${why}`;
    }
  }
  // Every tool call is answered in the next message, all of them in that one message, and nothing else is answered.
  for (let i = 1; i < messages.length; i += 2) {
    const content = messages[i].content;
    const calls = content.filter((b) => b.type === 'tool_use').map((b) => b.id);
    if (lastFallback(content) >= 0 && content.slice(0, lastFallback(content)).some((b) => b.type === 'tool_use' || b.type === 'thinking' || b.type === 'redacted_thinking')) {
      return `message ${i}: blocks before a fallback block must not be replayed`;
    }
    const next = messages[i + 1];
    if (!next) break; // a trailing assistant message: a pause_turn continuation
    const answered = Array.isArray(next.content) ? next.content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id) : [];
    if (new Set(answered).size !== answered.length) return `message ${i + 1}: a tool call is answered twice`;
    if (calls.some((id) => !answered.includes(id))) return `message ${i + 1}: every tool call must be answered in this one message`;
    if (answered.some((id) => !calls.includes(id))) return `message ${i + 1}: answers a tool call that was not made`;
  }
  if (Array.isArray(messages[0].content) && messages[0].content.some((b) => b.type === 'tool_result')) return 'message 0: nothing to answer yet';
  return null;
}

function checkUserBlock(b) {
  if (!isObj(b) || !USER_BLOCKS.has(b.type)) return 'block type not allowed';
  if (b.type === 'text') {
    if (Object.keys(b).some((k) => k !== 'type' && k !== 'text')) return 'text block has extra fields';
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > LIMITS.maxUserText) return 'bad text';
    return null;
  }
  if (Object.keys(b).some((k) => !['type', 'tool_use_id', 'content', 'is_error'].includes(k))) return 'tool_result has extra fields';
  if (typeof b.tool_use_id !== 'string' || !b.tool_use_id) return 'tool_result needs tool_use_id';
  if ('is_error' in b && typeof b.is_error !== 'boolean') return 'is_error must be true or false';
  const parts = typeof b.content === 'string' ? [{ type: 'text', text: b.content }] : b.content;
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > 4) return 'bad tool_result content';
  let n = 0;
  for (const p of parts) {
    if (!isObj(p) || p.type !== 'text' || typeof p.text !== 'string' || Object.keys(p).length !== 2) return 'tool_result content must be text';
    n += p.text.length;
  }
  return n > LIMITS.maxToolResult ? 'tool_result too long' : null;
}

function checkAssistantBlock(b) {
  if (!isObj(b) || !ASSISTANT_BLOCKS.has(b.type)) return 'block type not allowed';
  switch (b.type) {
    case 'text': return typeof b.text === 'string' ? null : 'bad text';
    case 'thinking': return typeof b.thinking === 'string' && typeof b.signature === 'string' ? null : 'bad thinking block';
    case 'redacted_thinking': return typeof b.data === 'string' ? null : 'bad redacted_thinking block';
    case 'tool_use': return typeof b.id === 'string' && TOOL_NAMES.includes(b.name) && isObj(b.input) ? null : 'bad tool_use block';
    case 'fallback': return isObj(b.from) && isObj(b.to) ? null : 'bad fallback block';
    default: return 'block type not allowed';
  }
}

/** In-memory counters for one instance. Best effort; see the header. */
export class RateLimiter {
  constructor(limits = LIMITS, now = Date.now) { this.L = limits; this.now = now; this.ips = new Map(); this.all = []; }
  /** Records one request if allowed. Returns null, or the seconds to wait. */
  take(ip) {
    const t = this.now();
    this.all = this.all.filter((x) => x > t - DAY);
    const lastHour = this.all.filter((x) => x > t - HOUR);
    if (this.all.length >= this.L.perDay) return Math.ceil((this.all[0] + DAY - t) / 1000);
    if (lastHour.length >= this.L.perHour) return Math.ceil((lastHour[0] + HOUR - t) / 1000);
    const mine = (this.ips.get(ip) ?? []).filter((x) => x > t - this.L.perIp.windowMs);
    if (mine.length >= this.L.perIp.n) { this.ips.set(ip, mine); return Math.ceil((mine[0] + this.L.perIp.windowMs - t) / 1000); }
    mine.push(t);
    this.ips.set(ip, mine);
    this.all.push(t);
    if (this.ips.size > 10000) for (const [k, v] of this.ips) if (!v.some((x) => x > t - this.L.perIp.windowMs)) this.ips.delete(k);
    return null;
  }
}

const clientIp = (request) => (request.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || request.headers.get('x-real-ip') || 'unknown';

/** Reads the body as text, refusing more than `max` bytes. Returns null when too large. */
async function readBody(request, max) {
  const declared = Number(request.headers.get('content-length'));
  if (declared > max) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The request the relay sends. Nothing from the client but the messages. */
export function buildParams(messages, env = {}) {
  return {
    model: env.TRACEHOP_MODEL || DEFAULT_MODEL,
    max_tokens: MAX_TOKENS,
    system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
    tools: TOOLS,
    tool_choice: { type: 'auto' },
    output_config: { effort: EFFORT },
    // automatic caching: a second breakpoint on the conversation so far, so each turn reads the last one's prefix
    cache_control: { type: 'ephemeral' },
    betas: BETAS,
    fallbacks: 'default',
    messages,
  };
}

/** Maps an upstream failure to a short kind. Never includes the message contents. */
export function errorKind(err) {
  // by name, so this module needs the SDK only when it calls the API (tests and the fake model run without it)
  if (err?.name === 'AbortError' || err?.name === 'APIUserAbortError') return 'aborted';
  if (err?.name === 'APIConnectionError' || err?.name === 'APIConnectionTimeoutError') return 'network';
  const status = typeof err?.status === 'number' ? err.status : null;
  if (status === 429) return 'rate_limited';
  if (status === 529 || status === 503) return 'overloaded';
  if (status === 401 || status === 403) return 'unavailable';
  if (status) return 'upstream';
  // not an API error: the SDK could not parse a streamed tool input as JSON
  return 'bad_output';
}

async function sdkUpstream(env) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 240_000 });
  return { stream: (params, { signal }) => client.beta.messages.stream(params, { signal }) };
}

/**
 * Makes the request handler. `upstream.stream(params, {signal})` returns an
 * async iterable of raw stream events with a finalMessage() method, as the
 * SDK's beta message stream does; tests and tools/serve.mjs pass a scripted one.
 */
export function createHandler({ env = process.env, upstream = null, now = Date.now, limits = LIMITS } = {}) {
  const limiter = new RateLimiter(limits, now);
  let real = null;
  return async function handle(request) {
    if (request.method !== 'POST') return reply(405, { error: 'POST only' }, { Allow: 'POST' });
    if (!sameOrigin(request)) return reply(403, { error: 'This relay answers only pages on this site.' });
    if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return reply(415, { error: 'JSON only' });
    const on = env.INVESTIGATOR_ENABLED === '1' && !!env.ANTHROPIC_API_KEY;
    const text = await readBody(request, limits.maxBodyBytes);
    if (text === null) return reply(413, { error: 'Request too large.' });
    let body;
    try { body = JSON.parse(text); } catch { return reply(400, { error: 'Not JSON.' }); }
    if (!isObj(body)) return reply(400, { error: 'Not a JSON object.' });
    // a probe is answered 200 either way, so a page with the relay switched off logs no failed request
    if (body.probe === true) return reply(200, { status: on ? 'available' : 'unavailable' });
    if (!on) return reply(503, { status: 'unavailable', error: 'The investigator is not available on this site.' });
    const why = checkMessages(body.messages);
    if (why) return reply(400, { error: why });
    if (body.messages.filter((m) => m.role === 'assistant').length >= MAX_TURNS) return reply(409, { status: 'step_limit', error: `At most ${MAX_TURNS} steps.` });
    const wait = limiter.take(clientIp(request));
    if (wait !== null) return reply(429, { status: 'rate_limited', error: 'Too many requests. Try again later.', retryAfter: wait }, { 'Retry-After': String(wait) });

    const params = buildParams(body.messages, env);
    const up = upstream ?? (real ??= await sdkUpstream(env));
    const enc = new TextEncoder();
    const ac = new AbortController();
    request.signal?.addEventListener?.('abort', () => ac.abort());
    const stream = new ReadableStream({
      async start(controller) {
        const send = (o) => { try { controller.enqueue(enc.encode(JSON.stringify(o) + '\n')); } catch { /* the page went away */ } };
        try {
          const s = up.stream(params, { signal: ac.signal });
          for await (const ev of s) {
            if (ev.type === 'content_block_start') send({ t: 'block', index: ev.index, type: ev.content_block?.type, name: ev.content_block?.name });
            else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') send({ t: 'text', index: ev.index, text: ev.delta.text });
          }
          const m = await s.finalMessage();
          send({ t: 'message', message: { id: m.id, model: m.model, role: m.role, content: m.content, stop_reason: m.stop_reason, stop_details: m.stop_details ?? null, usage: m.usage } });
        } catch (err) {
          const kind = errorKind(err);
          if (kind !== 'aborted') {
            console.error(`investigate: upstream ${kind}${typeof err?.status === 'number' ? ` ${err.status}` : ''}`);
            send({ t: 'error', kind });
          }
        } finally {
          try { controller.close(); } catch { /* already closed */ }
        }
      },
      cancel() { ac.abort(); },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  };
}

export default { fetch: createHandler() };
