// A scripted stand-in for the Claude Messages API, for tests and for trying the
// investigator by hand with no key and no network. tools/serve.mjs passes it to
// the relay (api/investigate.js) as its upstream, so the relay's own code runs:
// its checks, its pinned settings and its NDJSON stream.
//
// A script file (test-data/investigator-scripts.json) holds scenarios. The
// scenario is picked by the visitor's question: the first one whose `match`
// text the first user message contains. Turn n of the scenario answers the
// request that already holds n assistant messages. A turn is
//   {content: [...blocks], stop_reason, delayMs?, error?: {status}}
// and "{turn}" inside any string of it is replaced by the turn number, so a
// repeated turn has fresh tool_use ids. {"repeat": true} on a scenario repeats
// its last turn for ever. A turn with {drop: "stream"|"upstream", drops: n} fails
// its first n requests (counted for the life of this upstream) after its first
// block has started: "stream" ends the relay's stream with no final message, as a
// lost connection does; "upstream" fails as the SDK does when its connection to
// the API drops, so the relay sends {"t":"error","kind":"network"}.
//
// It also checks what the page sent back: every earlier assistant message must
// equal what this script sent for that turn, after the fallback echo rule
// (src/investigator-spec.js echoContent), and every request must carry the
// pinned settings. A mismatch answers 400, as the API would for a broken replay.
// `log` records one entry per request, with no message text, for the tests.

import { readFileSync } from 'node:fs';
import { echoContent } from '../src/investigator-spec.js';

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
});

const fill = (x, turn) => JSON.parse(JSON.stringify(x).replaceAll('{turn}', String(turn)));

const firstText = (m) => (typeof m?.content === 'string' ? m.content : (m?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'));

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; this.name = 'APIError'; }
}

export function fakeUpstream({ file, log = [] }) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const pick = (params) => data.scenarios.find((s) => firstText(params.messages[0]).includes(s.match)) ?? null;
  const dropped = new Map(); // "scenario:turn" -> failed requests so far
  const turnOf = (s, n) => {
    const t = s.turns[n] ?? (s.repeat ? s.turns.at(-1) : null);
    return t ? fill(t, n) : null;
  };

  function stream(params, { signal } = {}) {
    const s = pick(params);
    const n = params.messages.filter((m) => m.role === 'assistant').length;
    const last = params.messages.at(-1);
    const entry = {
      scenario: s?.name ?? null, turn: n,
      model: params.model, effort: params.output_config?.effort, maxTokens: params.max_tokens, toolChoice: params.tool_choice?.type,
      tools: params.tools.map((t) => t.name), strict: params.tools.every((t) => t.strict === true), eager: params.tools.every((t) => t.eager_input_streaming === true),
      systemCached: params.system?.[0]?.cache_control?.type === 'ephemeral', fallbacks: params.fallbacks, betas: params.betas,
      lastUser: last.role === 'user' && Array.isArray(last.content) ? last.content.map((b) => ({ type: b.type, id: b.tool_use_id ?? null, isError: b.is_error ?? false })) : [],
      replayOk: true,
    };
    log.push(entry);
    const fail = (status, why) => { entry.error = why; throw new ApiError(status, why); };
    let content = null, final = null;

    async function* events() {
      if (!s) {
        content = [{ type: 'text', text: 'No scripted answer for this question.' }];
        final = 'end_turn';
      } else {
        for (let k = 0; k < n; k++) {
          const sent = turnOf(s, k);
          const back = params.messages[2 * k + 1]?.content;
          if (!sent || JSON.stringify(back) !== JSON.stringify(echoContent(sent.content))) { entry.replayOk = false; fail(400, `assistant turn ${k} was not sent back unchanged`); }
        }
        const t = turnOf(s, n);
        if (!t) fail(400, 'the script has no more turns');
        if (t.delayMs) await sleep(t.delayMs, signal);
        if (t.error) fail(t.error.status, 'scripted error');
        content = t.content;
        final = t.stop_reason;
        const key = `${s.name}:${n}`;
        if (t.drop && (dropped.get(key) ?? 0) < (t.drops ?? 1)) {
          dropped.set(key, (dropped.get(key) ?? 0) + 1);
          entry.dropped = t.drop;
          yield { type: 'message_start', message: { id: `msg_fake_${n}`, type: 'message', role: 'assistant', model: params.model, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } };
          yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
          yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial text that never finishes. ' } };
          throw t.drop === 'upstream'
            ? Object.assign(new Error('Connection error.'), { name: 'APIConnectionError' })
            : Object.assign(new Error('dropped'), { name: 'AbortError' }); // the relay ends the stream and sends nothing more
        }
      }
      yield { type: 'message_start', message: { id: `msg_fake_${n}`, type: 'message', role: 'assistant', model: params.model, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } };
      for (let i = 0; i < content.length; i++) {
        const b = content[i];
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        const start = b.type === 'tool_use' ? { ...b, input: {} } : b.type === 'text' ? { type: 'text', text: '' } : b.type === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : b;
        yield { type: 'content_block_start', index: i, content_block: start };
        if (b.type === 'text') yield { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text } };
        if (b.type === 'tool_use') yield { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } };
        if (b.type === 'thinking') yield { type: 'content_block_delta', index: i, delta: { type: 'signature_delta', signature: b.signature } };
        yield { type: 'content_block_stop', index: i };
      }
      yield { type: 'message_delta', delta: { stop_reason: final }, usage: { output_tokens: 100 } };
      yield { type: 'message_stop' };
    }

    const it = events();
    return {
      [Symbol.asyncIterator]: () => it,
      async finalMessage() {
        for await (const _ of it) { /* drain if not yet read */ }
        return {
          id: `msg_fake_${n}`, model: params.model, role: 'assistant', content, stop_reason: final, stop_details: final === 'refusal' ? { type: 'refusal', category: null, explanation: null } : null,
          usage: { input_tokens: 1200, output_tokens: 100, cache_creation_input_tokens: n === 0 ? 3000 : 400, cache_read_input_tokens: n === 0 ? 0 : 3000 + 400 * (n - 1) },
        };
      },
    };
  }
  return { stream, log };
}
