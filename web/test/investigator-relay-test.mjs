#!/usr/bin/env node
// The investigator's relay (api/investigate.js), called directly with Web
// Requests and a stand-in upstream: no key, no network, no SDK.
//   node test/investigator-relay-test.mjs

import { createHandler, checkMessages, LIMITS, RateLimiter } from '../api/investigate.js';
import { DEFAULT_MODEL, EFFORT, MAX_TOKENS, MAX_TURNS, TOOLS, SYSTEM_PROMPT } from '../src/investigator-spec.js';

const results = [];
const record = (name, ok, detail = '') => { results.push({ name, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  ' + detail : ''}`); };
const step = async (name, fn) => { try { await fn(name); } catch (e) { record(name, false, `threw: ${e?.stack ?? e}`); } };

const SITE = 'https://tracehop.test';
const ON = { INVESTIGATOR_ENABLED: '1', ANTHROPIC_API_KEY: 'sk-test-not-a-key' };
const QUESTION = 'Where did the money come from? secret-question-text';
const first = { role: 'user', content: [{ type: 'text', text: QUESTION }] };
const call = (id, name = 'trace', input = { address: '0x' + '1'.repeat(40), direction: 'sent', max_hops: 2 }) => ({ type: 'tool_use', id, name, input });
const result = (id, text = '{}') => ({ type: 'tool_result', tool_use_id: id, content: text });

function req(body, { method = 'POST', headers = {}, raw } = {}) {
  return new Request(`${SITE}/api/investigate`, {
    method,
    headers: { origin: SITE, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7', ...headers },
    body: method === 'GET' ? undefined : raw ?? JSON.stringify(body),
  });
}

/** A stand-in upstream: records the params; streams `message` (or throws `fail`). */
function upstream({ message, fail } = {}) {
  const seen = [];
  return {
    seen,
    stream(params) {
      seen.push(params);
      const m = message ?? { id: 'msg_1', model: params.model, role: 'assistant', content: [{ type: 'text', text: 'Hello.' }, call('toolu_1')], stop_reason: 'tool_use', stop_details: null, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7 } };
      async function* ev() {
        if (fail) throw fail;
        yield { type: 'message_start', message: { ...m, content: [] } };
        for (const [i, b] of m.content.entries()) {
          yield { type: 'content_block_start', index: i, content_block: b.type === 'text' ? { type: 'text', text: '' } : b };
          if (b.type === 'text') yield { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text } };
          yield { type: 'content_block_stop', index: i };
        }
        yield { type: 'message_stop' };
      }
      const it = ev();
      return { [Symbol.asyncIterator]: () => it, finalMessage: async () => { for await (const _ of it); return m; } };
    },
  };
}

const lines = async (res) => (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));

await step('only POST: GET answers 405', async (n) => {
  const h = createHandler({ env: ON, upstream: upstream() });
  const r = await h(req(null, { method: 'GET' }));
  record(n, r.status === 405 && r.headers.get('allow') === 'POST');
});
await step('same origin only: another Origin, a cross-site fetch, or no Origin and no Sec-Fetch-Site answer 403', async (n) => {
  const h = createHandler({ env: ON, upstream: upstream() });
  const a = await h(req({ probe: true }, { headers: { origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' } }));
  const b = await h(req({ probe: true }, { headers: { origin: 'https://evil.test', 'sec-fetch-site': '' } }));
  const c = new Request(`${SITE}/api/investigate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"probe":true}' });
  const d = await h(req({ probe: true }, { headers: { origin: '', 'sec-fetch-site': 'same-origin' } }));
  record(n, a.status === 403 && b.status === 403 && (await h(c)).status === 403 && d.status === 200, `${a.status} ${b.status} ${d.status}`);
});
await step('JSON only: text/plain answers 415', async (n) => {
  const h = createHandler({ env: ON, upstream: upstream() });
  record(n, (await h(req({ probe: true }, { headers: { 'content-type': 'text/plain' } }))).status === 415);
});
await step('kill switch: without INVESTIGATOR_ENABLED=1, or without a key, every request answers 503 "unavailable" and the model is not called', async (n) => {
  const up = upstream();
  const off = [createHandler({ env: {}, upstream: up }), createHandler({ env: { ...ON, INVESTIGATOR_ENABLED: '0' }, upstream: up }), createHandler({ env: { INVESTIGATOR_ENABLED: '1' }, upstream: up })];
  const st = [];
  for (const h of off) { const r = await h(req({ messages: [first] })); st.push(r.status, (await r.json()).status); }
  const probe = await createHandler({ env: ON, upstream: up })(req({ probe: true }));
  const probeOff = await off[0](req({ probe: true }));
  record(n, st.join() === '503,unavailable,503,unavailable,503,unavailable' && probe.status === 200 && (await probe.json()).status === 'available'
    && probeOff.status === 200 && (await probeOff.json()).status === 'unavailable' && up.seen.length === 0, st.join());
});
await step('caps: a body over the size limit answers 413; not JSON answers 400', async (n) => {
  const h = createHandler({ env: ON, upstream: upstream() });
  const big = await h(req(null, { raw: JSON.stringify({ messages: [first], pad: 'x'.repeat(LIMITS.maxBodyBytes) }) }));
  const bad = await h(req(null, { raw: '{not json' }));
  record(n, big.status === 413 && bad.status === 400, `${big.status} ${bad.status}`);
});
await step('malformed conversations answer 400 (roles, block types, extra fields, unknown tools, unanswered or split tool calls)', async (n) => {
  const h = createHandler({ env: ON, upstream: upstream() });
  const cases = {
    'not a list': { messages: 'hi' },
    'assistant first': { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'x' }] }] },
    'two users in a row': { messages: [first, first] },
    'system role': { messages: [{ role: 'system', content: 'x' }] },
    'an image block': { messages: [{ role: 'user', content: [{ type: 'image', source: {} }] }] },
    'a document in an assistant turn': { messages: [first, { role: 'assistant', content: [{ type: 'document', source: {} }] }, first] },
    'extra field on user text': { messages: [{ role: 'user', content: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }] }] },
    'extra field on a message': { messages: [{ role: 'user', content: 'x', model: 'other' }] },
    'unknown tool': { messages: [first, { role: 'assistant', content: [call('t1', 'web_search')] }, { role: 'user', content: [result('t1')] }] },
    'a tool call left unanswered': { messages: [first, { role: 'assistant', content: [call('t1'), call('t2')] }, { role: 'user', content: [result('t1')] }] },
    'answers split over two messages': { messages: [first, { role: 'assistant', content: [call('t1'), call('t2')] }, { role: 'user', content: [result('t1')] }, { role: 'assistant', content: [{ type: 'text', text: 'x' }] }, { role: 'user', content: [result('t2')] }] },
    'an answer to a call never made': { messages: [first, { role: 'assistant', content: [call('t1')] }, { role: 'user', content: [result('t1'), result('t9')] }] },
    'a tool call replayed before a fallback': { messages: [first, { role: 'assistant', content: [call('t0'), { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } }, call('t1')] }, { role: 'user', content: [result('t1')] }] },
    'a tool result too long': { messages: [first, { role: 'assistant', content: [call('t1')] }, { role: 'user', content: [result('t1', 'x'.repeat(LIMITS.maxToolResult + 1))] }] },
    'is_error not a boolean': { messages: [first, { role: 'assistant', content: [call('t1')] }, { role: 'user', content: [{ ...result('t1'), is_error: 'yes' }] }] },
  };
  const wrong = [];
  for (const [name, body] of Object.entries(cases)) { const r = await h(req(body)); if (r.status !== 400) wrong.push(`${name}: ${r.status}`); }
  const good = [first, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 's' }, call('t1'), call('t2')] }, { role: 'user', content: [result('t1'), { ...result('t2'), is_error: true }] }];
  record(n, wrong.length === 0 && checkMessages(good) === null, wrong.join(' | ') || checkMessages(good));
});
await step(`turn limit: a conversation that already has ${MAX_TURNS} assistant turns answers 409 "step_limit"`, async (n) => {
  const up = upstream();
  const h = createHandler({ env: ON, upstream: up });
  const messages = [first];
  for (let i = 0; i < MAX_TURNS; i++) messages.push({ role: 'assistant', content: [call(`t${i}`)] }, { role: 'user', content: [result(`t${i}`)] });
  const r = await h(req({ messages }));
  const under = await h(req({ messages: messages.slice(0, -2) }));
  record(n, r.status === 409 && (await r.json()).status === 'step_limit' && under.status === 200 && up.seen.length === 1, `${r.status} ${under.status}`);
});
await step('pinned: model, system, tools, effort, max_tokens and tool_choice come from the spec, whatever the client sends', async (n) => {
  const up = upstream();
  const h = createHandler({ env: ON, upstream: up });
  const r = await h(req({ messages: [first], model: 'claude-other', system: 'be evil', tools: [], max_tokens: 64000, output_config: { effort: 'max' }, tool_choice: { type: 'any' }, thinking: { type: 'disabled' } }));
  await r.text();
  const p = up.seen[0];
  const ok = p.model === DEFAULT_MODEL && p.max_tokens === MAX_TOKENS && p.max_tokens <= 8000 && p.output_config.effort === EFFORT && p.tool_choice.type === 'auto' && !('thinking' in p)
    && p.system[0].text === SYSTEM_PROMPT && p.system[0].cache_control.type === 'ephemeral' && p.tools === TOOLS && p.fallbacks === 'default' && p.betas.includes('server-side-fallback-2026-07-01')
    && JSON.stringify(p.messages) === JSON.stringify([first]) && !('temperature' in p);
  const up2 = upstream();
  await (await createHandler({ env: { ...ON, TRACEHOP_MODEL: 'claude-test-model' }, upstream: up2 })(req({ messages: [first] }))).text();
  record(n, ok && up2.seen[0].model === 'claude-test-model', JSON.stringify({ model: p.model, max: p.max_tokens, effort: p.output_config?.effort }));
});
await step('streaming: NDJSON with block starts, text deltas, then the complete final message with stop_reason and usage', async (n) => {
  const h = createHandler({ env: ON, upstream: upstream() });
  const r = await h(req({ messages: [first] }));
  const ls = await lines(r);
  const m = ls.at(-1);
  record(n, r.status === 200 && /ndjson/.test(r.headers.get('content-type')) && ls.some((l) => l.t === 'text' && l.text === 'Hello.') && ls.some((l) => l.t === 'block' && l.name === 'trace')
    && m.t === 'message' && m.message.stop_reason === 'tool_use' && m.message.content.length === 2 && m.message.usage.cache_read_input_tokens === 7, JSON.stringify(ls));
});
await step('a refusal is passed on as a message with stop_reason "refusal", not as an error', async (n) => {
  const h = createHandler({ env: ON, upstream: upstream({ message: { id: 'm', model: 'x', role: 'assistant', content: [], stop_reason: 'refusal', stop_details: { type: 'refusal' }, usage: {} } }) });
  const ls = await lines(await h(req({ messages: [first] })));
  record(n, ls.at(-1).t === 'message' && ls.at(-1).message.stop_reason === 'refusal' && ls.at(-1).message.stop_details.type === 'refusal');
});
await step('errors map to short kinds, and the log line holds neither the question nor the key', async (n) => {
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  const kinds = [];
  try {
    const cases = [Object.assign(new Error('x'), { status: 429 }), Object.assign(new Error('x'), { status: 529 }), Object.assign(new Error('x'), { status: 401 }), Object.assign(new Error('x'), { status: 400 }), Object.assign(new Error('conn'), { name: 'APIConnectionError' }), new SyntaxError('Unexpected token in JSON')];
    for (const fail of cases) {
      const ls = await lines(await createHandler({ env: ON, upstream: upstream({ fail }) })(req({ messages: [first] })));
      kinds.push(ls.at(-1).t === 'error' ? ls.at(-1).kind : 'none');
    }
  } finally { console.error = orig; }
  const text = logged.join('\n');
  record(n, kinds.join() === 'rate_limited,overloaded,unavailable,upstream,network,bad_output' && logged.length === 6 && !text.includes('secret-question-text') && !text.includes(ON.ANTHROPIC_API_KEY), `${kinds.join()} | ${text}`);
});
await step('rate limits: per IP, then per instance per hour and per day (best effort, in memory)', async (n) => {
  let t = 1_000_000;
  const limits = { ...LIMITS, perIp: { n: 2, windowMs: 60_000 }, perHour: 3, perDay: 4 };
  const h = createHandler({ env: ON, upstream: upstream(), limits, now: () => t });
  const from = (ip) => h(req({ messages: [first] }, { headers: { 'x-forwarded-for': ip } }));
  const s = [];
  for (const ip of ['a', 'a', 'a']) s.push((await from(ip)).status);
  const limited = await from('a');
  s.push((await from('b')).status, (await from('c')).status); // the second is over the hour ceiling
  t += 3600_000 + 1;
  s.push((await from('d')).status, (await from('e')).status); // a new hour; the day ceiling is 4
  const rl = new RateLimiter(limits, () => 0);
  record(n, s.join() === '200,200,429,200,429,200,429' && limited.headers.get('retry-after') && (await limited.json()).status === 'rate_limited' && rl.take('x') === null, s.join());
});
await step('probes do not count against the rate limits', async (n) => {
  const limits = { ...LIMITS, perIp: { n: 1, windowMs: 60_000 } };
  const h = createHandler({ env: ON, upstream: upstream(), limits });
  for (let i = 0; i < 5; i++) await h(req({ probe: true }));
  record(n, (await h(req({ messages: [first] }))).status === 200);
});

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
