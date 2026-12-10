'use strict';
// Duo mode tests. Runs the real proxy against a fake NIM server: no network, no API key needed.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const KEY = 'test-client-key-1234567890';
let passed = 0;
let failed = 0;
const ok = (cond, name, extra) => {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}${extra ? ' :: ' + extra : ''}`); }
};

// ---------------------------------------------------------------- fake NVIDIA
const seen = []; // every upstream request, in order
const fake = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: ['writer-m', 'planner-m', 'bad-planner', 'refuser', 'empty-planner'].map((id) => ({ id })) }));
    }
    const body = JSON.parse(raw);
    const isPlanner = String((body.messages[0] || {}).content).includes('planning assistant');
    seen.push({ model: body.model, isPlanner, body });
    if (body.model === 'slow-planner') { return setTimeout(() => { try { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'STATE: late' }, finish_reason: 'stop' }] })); } catch (_) {} }, 3000); }
    if (body.model === 'bad-planner') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'boom' } }));
    }
    let text = isPlanner ? 'STATE: the letter is unopened.\nRULES: never write for the user.\nNEXT: she hesitates.' : 'The writer replies in character.';
    if (isPlanner && body.model === 'refuser') text = "I'm sorry, but I can't help with that.";
    if (isPlanner && body.model === 'empty-planner') text = '';
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
  });
});

// ---------------------------------------------------------------- proxy launcher
function startProxy(port, fakePort, extraEnv, modelsFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: Object.assign({}, process.env, {
        PORT: String(port), NIM_API_KEY: 'nv-test', CLIENT_AUTH_KEY: KEY, NIM_BASE_URL: `http://127.0.0.1:${fakePort}/v1`,
        SKIP_VALIDATION: '1', DEFAULT_PRESET: 'gritty', MODELS_FILE: modelsFile || path.join(__dirname, '..', 'models.json'),
      }, extraEnv || {}),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout.on('data', (d) => (logs += d));
    child.stderr.on('data', (d) => (logs += d));
    child.logs = () => logs;
    const t = setInterval(() => { if (logs.includes('listening on port')) { clearInterval(t); resolve(child); } }, 50);
    child.on('exit', (c) => { clearInterval(t); reject(new Error('proxy exited: ' + logs)); });
  });
}

async function chat(port, model, extra) {
  const body = Object.assign({
    model,
    messages: [
      { role: 'system', content: 'You are Mara. You must never speak for the user.\nMara guards a sealed letter.' },
      { role: 'user', content: 'I hand her the letter.' },
    ],
  }, extra || {});
  const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` }, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, headers: r.headers, text, json: (() => { try { return JSON.parse(text); } catch (_) { return null; } })() };
}
const lastUser = (b) => { const m = b.messages[b.messages.length - 1]; return typeof m.content === 'string' ? m.content : JSON.stringify(m.content); };

(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const fp = fake.address().port;

  // nickname pair for the alias test
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-'));
  const mf = path.join(tmp, 'models.json');
  fs.writeFileSync(mf, JSON.stringify({ recommended: [{ id: 'planner-m', effort_style: 'deepseek' }], aliases: { 'my-duo': 'writer-m:high+planner-m:off', short: 'writer-m' } }));

  const P1 = 18081;
  const proxy = await startProxy(P1, fp, { PLANNER_EFFORT: 'low' }, mf);
  try {
    console.log('single model (unchanged behaviour)');
    seen.length = 0;
    let r = await chat(P1, 'writer-m');
    ok(r.status === 200 && seen.length === 1 && !seen[0].isPlanner, 'one upstream call, no planner');
    ok(!r.headers.get('x-proxy-planner'), 'no x-proxy-planner header');
    ok(/Before replying, re-read/.test(lastUser(seen[0].body)), 'rule pinning still applies without duo');

    console.log('writer+planner');
    seen.length = 0;
    r = await chat(P1, 'writer-m+planner-m');
    ok(r.status === 200 && seen.length === 2, 'two upstream calls', `got ${seen.length}`);
    ok(seen[0] && seen[0].isPlanner && seen[0].model === 'planner-m', 'planner called first, with the planner model');
    ok(seen[1] && !seen[1].isPlanner && seen[1].model === 'writer-m', 'writer called second, with the writer model');
    ok(seen[0] && seen[0].body.stream === false && seen[0].body.messages.length === 2, 'planner gets one transcript message, non-streaming');
    ok(seen[0] && seen[0].body.messages[1].content.includes('I hand her the letter.') && seen[0].body.messages[1].content.includes('sealed letter'), 'planner sees the card and the chat');
    ok(seen[1] && lastUser(seen[1].body).includes('the letter is unopened'), 'writer receives the brief at the end');
    ok(seen[1] && !/Before replying, re-read/.test(lastUser(seen[1].body)), 'rule pinning skipped when a brief is used');
    ok(seen[1] && seen[1].body.messages[0].content.includes('character engine'), 'preset (@gritty default) still applies to the writer');
    ok(r.headers.get('x-proxy-planner') === 'planner-m' && r.headers.get('x-proxy-model') === 'writer-m', 'headers name planner and writer');
    ok(r.json && r.json.choices[0].message.content === 'The writer replies in character.', 'client sees only the writer reply');

    console.log('writer+self and effort suffixes');
    seen.length = 0;
    r = await chat(P1, 'writer-m:high+self:off');
    ok(seen.length === 2 && seen[0].model === 'writer-m' && seen[1].model === 'writer-m', '+self uses the writer for both jobs');
    ok(seen[0] && seen[0].body.chat_template_kwargs && seen[0].body.chat_template_kwargs.thinking === false, 'planner :off turns its thinking off');
    ok(seen[1] && seen[1].body.chat_template_kwargs && seen[1].body.chat_template_kwargs.thinking === true, 'writer :high keeps its thinking on');
    ok(seen[0] && seen[0].body.model === 'writer-m' && !JSON.stringify(seen[0].body).includes(':off'), 'suffixes never reach NVIDIA');

    console.log("the client's thinking slider (reasoning_effort)");
    seen.length = 0;
    r = await chat(P1, 'writer-m+planner-m', { reasoning_effort: 'high' });
    ok(seen.length === 2 && seen[1].body.chat_template_kwargs.thinking === true, 'slider high: writer thinks');
    ok(seen[0].body.chat_template_kwargs.reasoning_effort === 'low', 'slider high: planner is NOT raised, stays low');
    ok(seen.every((x) => x.body.reasoning_effort === undefined), 'the client field is never forwarded as-is');
    seen.length = 0;
    r = await chat(P1, 'writer-m+planner-m', { reasoning_effort: 'off' });
    ok(seen[1].body.chat_template_kwargs.thinking === false && seen[0].body.chat_template_kwargs.thinking === false, 'slider off: writer and planner both stop thinking');
    seen.length = 0;
    r = await chat(P1, 'writer-m+planner-m', { reasoning_effort: 'minimal' });
    ok(seen[0].body.chat_template_kwargs.reasoning_effort === 10, 'slider minimal: planner drops to minimal too');
    seen.length = 0;
    r = await chat(P1, 'writer-m+planner-m:high', { reasoning_effort: 'off' });
    ok(seen[0].body.chat_template_kwargs.reasoning_effort === 'high' && seen[1].body.chat_template_kwargs.thinking === false, 'an effort typed on the planner beats the slider');

    console.log('preset in the middle of the field');
    seen.length = 0;
    r = await chat(P1, 'writer-m+planner-m@plain');
    ok(seen.length === 2 && seen[1].body.messages[0].content.includes('Mara') && !seen[1].body.messages[0].content.includes('character engine'), '@plain works with duo');

    console.log('nicknames from models.json');
    seen.length = 0;
    r = await chat(P1, 'my-duo');
    ok(seen.length === 2 && seen[0].model === 'planner-m' && seen[1].model === 'writer-m', 'a nickname can stand for a whole pair');
    ok(seen[1] && seen[1].body.chat_template_kwargs && seen[1].body.chat_template_kwargs.thinking === true, 'levels inside the nickname are honoured');
    seen.length = 0;
    r = await chat(P1, 'my-duo+self');
    ok(seen.length === 2 && seen[0].model === 'writer-m', 'typing +planner explicitly beats the nickname');
    seen.length = 0;
    r = await chat(P1, 'short');
    ok(seen.length === 1, 'a plain nickname still means one model');

    console.log('planner failures are harmless');
    for (const [name, model] of [['error 500', 'bad-planner'], ['refusal', 'refuser'], ['empty reply', 'empty-planner']]) {
      seen.length = 0;
      r = await chat(P1, `writer-m+${model}`);
      const w = seen.filter((s) => !s.isPlanner);
      ok(r.status === 200 && w.length === 1, `${name}: writer still answers`);
      ok(w[0] && !lastUser(w[0].body).includes('letter is unopened'), `${name}: no brief injected`);
      ok(w[0] && /Before replying, re-read/.test(lastUser(w[0].body)), `${name}: falls back to normal rule pinning`);
      ok(r.headers.get('x-proxy-planner') === 'skipped', `${name}: header says skipped`);
    }

    console.log('streaming');
    seen.length = 0;
    r = await chat(P1, 'writer-m+planner-m', { stream: true });
    ok(r.status === 200 && r.text.includes('The writer replies in character.') && r.text.includes('[DONE]'), 'writer reply streams through');
    ok(seen.length === 2 && seen[0].body.stream === false && seen[1].body.stream === true, 'planner non-streaming, writer streaming');
    ok(r.headers.get('x-proxy-planner') === 'planner-m', 'planner header present on streams');

    console.log('bad input and skips');
    r = await chat(P1, 'a+b+c');
    ok(r.status === 400 && /at most one/.test(r.text), 'two "+" is a clear 400');
    r = await chat(P1, 'writer-m+');
    ok(r.status === 400 && /Nothing after/.test(r.text), 'empty planner is a clear 400');
    seen.length = 0;
    r = await chat(P1, 'writer-m+planner-m', { tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] });
    ok(seen.length === 1 && !seen[0].isPlanner, 'tool-calling requests skip the planner');
    seen.length = 0;
    r = await chat(P1, 'writer-m+none');
    ok(seen.length === 1, '+none means no planner');
  } finally { proxy.kill(); }

  console.log('defaults: planner thinking is off');
  const P5 = 18085;
  const dflt = await startProxy(P5, fp, {}, mf);
  try {
    seen.length = 0;
    await chat(P5, 'writer-m+planner-m', { reasoning_effort: 'high' });
    ok(seen.length === 2 && seen[0].body.chat_template_kwargs.thinking === false && seen[1].body.chat_template_kwargs.thinking === true, 'planner defaults to no thinking even when the writer thinks hard');
  } finally { dflt.kill(); }

  console.log('AUTO_DUO on');
  const P2 = 18082;
  const auto = await startProxy(P2, fp, { AUTO_DUO: 'true' }, mf);
  try {
    seen.length = 0;
    let r = await chat(P2, 'writer-m');
    ok(seen.length === 2 && seen[0].model === 'writer-m' && seen[0].isPlanner && r.headers.get('x-proxy-planner') === 'writer-m', 'single model plans for itself');
    seen.length = 0;
    r = await chat(P2, 'writer-m+none');
    ok(seen.length === 1, '+none opts out');
    seen.length = 0;
    r = await chat(P2, 'writer-m+planner-m');
    ok(seen.length === 2 && seen[0].model === 'planner-m', 'explicit planner still wins');
  } finally { auto.kill(); }

  console.log('AUTO_DUO with PLANNER_MODEL');
  const P3 = 18083;
  const auto2 = await startProxy(P3, fp, { AUTO_DUO: 'true', PLANNER_MODEL: 'planner-m', LOG_BRIEF: 'true' }, mf);
  try {
    seen.length = 0;
    await chat(P3, 'writer-m');
    ok(seen.length === 2 && seen[0].model === 'planner-m' && seen[1].model === 'writer-m', 'server-wide planner is used');
    await new Promise((r) => setTimeout(r, 300)); // the DONE line is logged just after the reply is sent
    ok(/\(planner [\d.]+s \+ writer [\d.]+s\)/.test(auto2.logs()), 'DONE line shows the planner / writer time split');
    ok(auto2.logs().includes('[BRIEF 1]') && auto2.logs().includes('the letter is unopened'), 'LOG_BRIEF prints the brief');
  } finally { auto2.kill(); }

  console.log('planner timeout');
  const P4 = 18084;
  const slow = await startProxy(P4, fp, { PLANNER_TIMEOUT_MS: '1000' }, mf);
  try {
    seen.length = 0;
    const t0 = Date.now();
    const r = await chat(P4, 'writer-m+slow-planner');
    const w = seen.filter((x) => !x.isPlanner);
    ok(r.status === 200 && w.length === 1 && r.headers.get('x-proxy-planner') === 'skipped', 'a slow planner is dropped and the writer answers');
    ok(Date.now() - t0 < 2500, 'and the chat is not held up for long', `${Date.now() - t0}ms`);
    seen.length = 0;
    const t1 = Date.now();
    const r2 = await chat(P4, 'writer-m+slow-planner');
    ok(seen.filter((x) => x.isPlanner).length === 0 && seen.length === 1, 'cooldown: the failed planner is not called again right away');
    ok(r2.status === 200 && r2.headers.get('x-proxy-planner') === 'skipped' && Date.now() - t1 < 800, 'cooldown: the second message is not slowed down at all', `${Date.now() - t1}ms`);
    ok(slow.logs().includes('sits out for another'), 'cooldown: the log says why');
    seen.length = 0;
    await chat(P4, 'writer-m+planner-m');
    ok(seen.length === 2 && seen[0].model === 'planner-m', 'cooldown only affects the planner that failed');
  } finally { slow.kill(); }

  console.log(`\n${passed} passed, ${failed} failed`);
  fake.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
