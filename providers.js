'use strict';
// Tests for the two-provider setup (NVIDIA NIM + OpenRouter) against fake servers. No network, no real keys.
// Run: node test/providers.js   (or: npm test)
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const SERVER = path.join(__dirname, '..', 'server.js');
const CLIENT = 'testtesttesttest1234';
let passed = 0;
let failed = 0;
const ok = (cond, name) => {
  if (cond) { passed++; console.log(`  ok   ${name}`); } else { failed++; console.error(`  FAIL ${name}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A fake provider: records every chat request and answers with whatever `handler` says.
function fake(port) {
  const calls = [];
  const state = { handler: null, models: [] };
  const srv = http.createServer((q, s) => {
    let b = '';
    q.on('data', (d) => (b += d));
    q.on('end', () => {
      if (q.url.endsWith('/models')) { s.setHeader('content-type', 'application/json'); return s.end(JSON.stringify({ data: state.models })); }
      const body = b ? JSON.parse(b) : {};
      const call = { auth: q.headers.authorization, body };
      calls.push(call);
      const r = (state.handler && state.handler(call, calls.length)) || { status: 200 };
      if (r.status !== 200) { s.writeHead(r.status, { 'content-type': 'application/json' }); return s.end(JSON.stringify({ error: { message: r.message || 'error' } })); }
      s.setHeader('content-type', 'application/json');
      s.end(JSON.stringify({ choices: [{ message: { content: r.content || 'ok' }, finish_reason: 'stop' }] }));
    });
  });
  return new Promise((res) => srv.listen(port, () => res({ srv, calls, state, reset() { calls.length = 0; state.handler = null; } })));
}

async function withProxy(extraEnv, fn) {
  const nim = await fake(9911);
  const orr = await fake(9912);
  const env = Object.assign({}, process.env, {
    PORT: '9913', CLIENT_AUTH_KEY: CLIENT, SKIP_VALIDATION: '1', THINKING: 'off', REASONING: 'hide',
    NIM_BASE_URL: 'http://127.0.0.1:9911/v1', OPENROUTER_BASE_URL: 'http://127.0.0.1:9912/v1',
    RATE_LIMIT_RETRIES: '2', RATE_LIMIT_MAX_WAIT_MS: '3000',
  }, extraEnv);
  for (const k of ['NIM_API_KEY', 'NIM_API_KEYS', 'OPENROUTER_API_KEY', 'OPENROUTER_API_KEYS', 'FALLBACK_MODELS']) if (!(k in extraEnv)) delete env[k];
  const p = spawn('node', [SERVER], { env, stdio: 'ignore' });
  await sleep(700);
  const chat = async (model, extra) => {
    nim.calls.length = 0; orr.calls.length = 0;
    const r = await fetch('http://127.0.0.1:9913/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${CLIENT}`, 'content-type': 'application/json' },
      body: JSON.stringify(Object.assign({ model, messages: [{ role: 'user', content: 'hi' }] }, extra || {})),
    });
    return { status: r.status, headers: r.headers, json: await r.json().catch(() => null) };
  };
  try { await fn({ nim, orr, chat }); } finally { p.kill(); nim.srv.close(); orr.srv.close(); await sleep(150); }
}

(async () => {
  console.log('both providers set up');
  await withProxy({ NIM_API_KEYS: 'n1', OPENROUTER_API_KEYS: 'o1,o2', FALLBACK_MODELS: 'qwen/qwen4-35b-a3b' }, async ({ nim, orr, chat }) => {
    let r = await chat('nvidia/nemotron-3.5-lightning-30b-a3b');
    ok(r.status === 200 && nim.calls.length === 1 && orr.calls.length === 0, 'a normal model goes to NVIDIA only');
    ok(nim.calls[0].auth === 'Bearer n1', 'NVIDIA gets the NVIDIA key');

    r = await chat('or/google/gemma-4-31b-it:free');
    ok(r.status === 200 && orr.calls.length === 1 && nim.calls.length === 0, 'or/ goes to OpenRouter only');
    const b = orr.calls[0].body;
    ok(b.model === 'google/gemma-4-31b-it:free', 'the or/ prefix is dropped and :free is kept');
    ok(/^Bearer o[12]$/.test(orr.calls[0].auth), 'OpenRouter gets an OpenRouter key');
    ok(b.chat_template_kwargs === undefined, 'no NVIDIA-only thinking flags are sent to OpenRouter');
    ok(b.reasoning && b.reasoning.effort === 'none', 'THINKING=off becomes reasoning.effort=none');

    r = await chat('or/deepseek/deepseek-v4.1-flash:high', { max_tokens: 500 });
    ok(orr.calls[0].body.reasoning.effort === 'high', ':high becomes reasoning.effort=high');
    ok(orr.calls[0].body.max_tokens >= 8192, 'max_tokens is raised so reasoning leaves room for the answer');
    r = await chat('or/deepseek/deepseek-v4.1-flash:extra');
    ok(orr.calls[0].body.reasoning.effort === 'xhigh', ':extra becomes xhigh');

    // keys rotate round-robin per provider
    await chat('or/a/b'); const first = orr.calls[0].auth;
    await chat('or/a/b'); const second = orr.calls[0].auth;
    ok(first !== second, 'OpenRouter keys rotate round-robin');

    // a model that cannot switch reasoning off: "none" is refused, "low" is sent instead
    orr.state.handler = (c) => (c.body.reasoning && c.body.reasoning.effort === 'none' ? { status: 400, message: 'reasoning is mandatory' } : { status: 200 });
    r = await chat('or/moonshotai/kimi-k3.1-pro');
    ok(r.status === 200 && orr.calls.length === 2 && orr.calls[1].body.reasoning.effort === 'low', 'refused "none" falls back to "low"');
    orr.reset();

    // the daily cap on :free models: no waiting, no retries, the fallback answers
    orr.state.handler = () => ({ status: 429, message: 'Rate limit exceeded: free-models-per-day. Add credits' });
    r = await chat('or/google/gemma-4-31b-it:free');
    ok(r.status === 200 && orr.calls.length === 1, 'a daily-cap 429 is not retried or rotated');
    ok(nim.calls.length === 1 && nim.calls[0].body.model === 'qwen/qwen4-35b-a3b' && r.headers.get('x-proxy-fallback') === 'true', 'the NVIDIA fallback model answers instead');
    orr.reset();

    orr.state.handler = () => ({ status: 402, message: 'insufficient credits' });
    r = await chat('or/z-ai/glm-5.4');
    ok(r.status === 200 && nim.calls.length === 1, 'out of credits (402) hands over to the fallback');
    orr.reset();

    // a bad first key moves on to the next one
    let n = 0;
    orr.state.handler = () => (++n === 1 ? { status: 401, message: 'bad key' } : { status: 200 });
    r = await chat('or/a/b');
    ok(r.status === 200 && orr.calls.length === 2 && orr.calls[0].auth !== orr.calls[1].auth, '401 switches to the next OpenRouter key');
    orr.reset();

    // duo across providers: NVIDIA plans, OpenRouter writes
    nim.state.handler = () => ({ status: 200, content: 'STATE: s1\nRULES: r1\nNEXT: n1' });
    r = await chat('or/deepseek/deepseek-v4.1-flash:off+nvidia/nemotron-3.5-super-vl-120b-a12b:minimal');
    ok(nim.calls.length === 1 && nim.calls[0].body.model === 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'cross-provider duo: the planner is called on NVIDIA');
    ok(orr.calls.length === 1 && JSON.stringify(orr.calls[0].body.messages).includes('STATE: s1'), 'cross-provider duo: the writer on OpenRouter gets the brief');
  });

  console.log("each model's own effort words");
  const fs = require('fs');
  const file = path.join(require('os').tmpdir(), 'efforts-models.json');
  fs.writeFileSync(file, JSON.stringify({ recommended: [{ id: 'x/declared', efforts: ['none', 'high'] }] }));
  await withProxy({ NIM_API_KEYS: 'n1', OPENROUTER_API_KEYS: 'o1', MODELS_FILE: file }, async ({ nim, orr, chat }) => {
    let r = await chat('x/unlisted:off');
    ok(nim.calls[0].body.reasoning_effort === 'none', 'an unlisted NVIDIA model gets "none" for :off');

    nim.state.handler = (c) => (c.body.reasoning_effort === 'none' ? { status: 400, message: "reasoning_effort 'none' is not supported. Supported values are: minimal, low, high" } : { status: 200 });
    r = await chat('x/picky:off');
    ok(r.status === 200 && nim.calls.length === 2 && nim.calls[1].body.reasoning_effort === 'minimal', 'a refusal that lists the words is retried with the closest one');
    r = await chat('x/picky:off');
    ok(nim.calls.length === 1 && nim.calls[0].body.reasoning_effort === 'minimal', 'and remembered');
    r = await chat('x/picky:medium');
    ok(nim.calls[0].body.reasoning_effort === 'low', ':medium uses the next lower word');
    nim.reset();

    r = await chat('x/declared:low');
    ok(nim.calls[0].body.reasoning_effort === 'high', 'models.json "efforts": :low never turns into "off"');
    r = await chat('x/declared:off');
    ok(nim.calls[0].body.reasoning_effort === 'none', 'models.json "efforts": :off sends its off word');

    orr.state.models = [
      { id: 'a/must', reasoning: { mandatory: true, supported_efforts: ['max', 'high', 'low'] } },
      { id: 'a/plain', supported_parameters: ['temperature'] },
    ];
    r = await chat('or/a/must:off');
    ok(orr.calls.length === 1 && orr.calls[0].body.reasoning.effort === 'low', 'OpenRouter list: a model that must reason gets its lowest word for :off');
    r = await chat('or/a/must:medium');
    ok(orr.calls[0].body.reasoning.effort === 'low', 'OpenRouter list: levels fit the supported words');
    r = await chat('or/a/plain:high');
    ok(orr.calls[0].body.reasoning === undefined, 'OpenRouter list: a non-reasoning model gets no setting');
  });
  fs.unlinkSync(file);

  console.log('OpenRouter only');
  await withProxy({ OPENROUTER_API_KEYS: 'o1' }, async ({ nim, orr, chat }) => {
    let r = await chat('or/a/b');
    ok(r.status === 200 && orr.calls.length === 1, 'the proxy starts and works with only an OpenRouter key');
    r = await chat('nvidia/nemotron-3.5-lightning-30b-a3b');
    ok(r.status !== 200 && nim.calls.length === 0 && JSON.stringify(r.json).includes('NIM_API_KEYS'), 'an NVIDIA model without an NVIDIA key says what to add');
    const m = await (await fetch('http://127.0.0.1:9913/v1/models', { headers: { authorization: `Bearer ${CLIENT}` } })).json();
    ok(m.data.some((x) => x.id === 'or/deepseek/deepseek-v4.1-flash'), '/v1/models lists the or/ models');
  });

  console.log('NVIDIA only (nothing changes)');
  await withProxy({ NIM_API_KEYS: 'n1' }, async ({ nim, orr, chat }) => {
    let r = await chat('nvidia/nemotron-3.5-lightning-30b-a3b');
    ok(r.status === 200 && nim.calls.length === 1, 'plain NVIDIA use still works');
    r = await chat('or/a/b');
    ok(r.status !== 200 && orr.calls.length === 0 && JSON.stringify(r.json).includes('OPENROUTER_API_KEYS'), 'an or/ model without an OpenRouter key says what to add');
    const m = await (await fetch('http://127.0.0.1:9913/v1/models', { headers: { authorization: `Bearer ${CLIENT}` } })).json();
    ok(!m.data.some((x) => String(x.id).startsWith('or/')), '/v1/models hides or/ models when there is no OpenRouter key');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
