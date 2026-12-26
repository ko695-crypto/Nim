'use strict';

/*
 * nim-proxy: a small OpenAI-compatible front door for NVIDIA NIM.
 * No dependencies, just Node 18+ (built-in http + fetch).
 *
 * You type the REAL NIM model name (e.g. deepseek-ai/deepseek-v4.1-flash)
 * into your client. The startup log lists which names are live right now.
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let VERSION = '1.0.0';
try {
  VERSION = require('./package.json').version || VERSION;
} catch (_) {
  /* package.json missing: keep the default */
}
const env = process.env;

// ---------------------------------------------------------------- config

const configProblems = [];

// Unset or blank -> default. Set but not a number (or too small) -> a clear startup error,
// instead of silently ignoring a typo.
function intEnv(name, def, min) {
  const raw = (env[name] || '').trim();
  if (raw === '') return def;
  const v = Number(raw);
  if (!Number.isInteger(v) || (min !== undefined && v < min)) {
    configProblems.push(`${name} must be a whole number${min !== undefined ? ' of at least ' + min : ''} (got "${raw}").`);
    return def;
  }
  return v;
}
function boolEnv(name) {
  return /^(1|true|yes|on)$/i.test((env[name] || '').trim());
}

// ---------------------------------------------------------------- reasoning effort levels
//
// One scale for every model: off, minimal, low, medium, high, extra, max.
// Each model family spells "how hard to think" differently, so a "style" translates a level
// into whatever that family understands. Which style a model uses is set in models.json
// ("effort_style"). Models without a known style still get on/off plus a max_tokens floor.

const LEVELS = ['minimal', 'low', 'medium', 'high', 'extra', 'max'];
const LEVEL_ALIASES = { min: 'minimal', xhigh: 'extra', 'x-high': 'extra', 'extra-high': 'extra', none: 'off', disabled: 'off', auto: 'default' };

// Returns one of off|low|medium|high|extra|max|default, or null if the text isn't a level.
function parseLevel(v) {
  const t = String(v === undefined || v === null ? '' : v).trim().toLowerCase();
  if (!t) return null;
  if (t === 'off' || t === 'default' || LEVELS.includes(t)) return t;
  return LEVEL_ALIASES[t] || null;
}

// max_tokens floor and (for "budget" style) thinking-token budget per level. Editable via "levels" in models.json.
const LEVEL_CFG = {
  minimal: { max_tokens: 2048, budget: 256 },
  low: { max_tokens: 4096, budget: 1024 },
  medium: { max_tokens: 6144, budget: 2048 },
  high: { max_tokens: 8192, budget: 4096 },
  extra: { max_tokens: 16384, budget: 8192 },
  max: { max_tokens: 32768, budget: 16384 },
};

const STYLES = {
  // No known effort setting. Levels only turn thinking on/off and set the max_tokens floor.
  // "off" also sends reasoning_effort=none, for models whose off switch is that word; refusals are learned from.
  none: { canOff: true, offValue: 'none', where: 'top', key: 'reasoning_effort' },
  // DeepSeek V4.x: chat_template_kwargs.reasoning_effort. Its named steps are low/high/xhigh/max, and it also
  // takes a plain number 1-100, which fills the gaps (minimal and medium). If the endpoint refuses a number,
  // "safe" is the named step sent instead.
  deepseek: {
    canOff: true,
    where: 'kwargs',
    key: 'reasoning_effort',
    map: { minimal: 10, low: 'low', medium: 37, high: 'high', extra: 'xhigh', max: 'max' },
    safe: { minimal: 'low', medium: 'low' },
  },
  // OpenAI style (gpt-oss): top-level reasoning_effort, low/medium/high (nothing below low). Can't be switched off.
  effort: { canOff: false, where: 'top', key: 'reasoning_effort', map: { low: 'low', medium: 'medium', high: 'high' } },
  // Muse Glimmer: chat_template_kwargs.reasoning_strength. Can't be switched off.
  strength: { canOff: false, where: 'kwargs', key: 'reasoning_strength', map: { low: 'low', medium: 'medium', high: 'high', extra: 'xhigh' } },
  // StepFun Step 5 Preview: top-level reasoning_effort with the whole ladder; "none" turns it off.
  // Its thinking flags are NOT a switch (enable_thinking=false only hides the reasoning, it still gets generated
  // and still costs tokens), so the proxy doesn't send them to this model at all.
  stepfun: {
    canOff: true,
    noFlags: true,
    offValue: 'none',
    where: 'top',
    key: 'reasoning_effort',
    map: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', extra: 'xhigh', max: 'max' },
  },
  // Inkling 2: top-level reasoning_effort. NVIDIA's self-hosting guide lists minimal to max; the hosted API's list
  // starts at low, so if the hosted endpoint refuses "minimal", "low" is sent instead. Off also uses "minimal".
  inkling: {
    canOff: true,
    noFlags: true,
    offValue: 'minimal',
    offSafe: 'low',
    where: 'top',
    key: 'reasoning_effort',
    map: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', extra: 'xhigh', max: 'max' },
    safe: { minimal: 'low' },
  },
  // OpenRouter (models typed as or/...): one unified setting, reasoning.effort. "none" turns reasoning off, but models
  // that must reason refuse it, so the proxy then sends "low" instead.
  openrouter: {
    canOff: true,
    noFlags: true,
    offValue: 'none',
    offSafe: 'low',
    where: 'reasoning',
    key: 'effort',
    map: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', extra: 'xhigh', max: 'max' },
  },
  // Nemotron: a thinking-token budget (top-level reasoning_budget).
  budget: { canOff: true, where: 'top', key: 'reasoning_budget', budget: true },
};

// The gentler of two effort levels. 'default' means "no opinion", so the other one wins.
const RANK = ['off', ...LEVELS];
function gentler(a, b) {
  const ia = RANK.indexOf(a);
  const ib = RANK.indexOf(b);
  if (ib < 0) return a;
  if (ia < 0) return b;
  return ia <= ib ? a : b;
}

// level -> what to send for this style. Levels a style lacks round DOWN to the nearest one it has.
function resolveEffort(styleName, level) {
  const st = STYLES[styleName] || STYLES.none;
  let eff = level;
  let note = '';
  if (level === 'off') {
    if (st.canOff) {
      const native = st.offValue !== undefined ? { where: st.where, key: st.key, value: st.offValue } : null;
      if (native && st.offSafe !== undefined) native.safe = st.offSafe;
      return { level: 'off', native, note };
    }
    eff = 'low';
    note = 'this model cannot turn reasoning off, so "off" became "low"';
  }
  if (st.budget) return { level: eff, native: { where: st.where, key: st.key, value: LEVEL_CFG[eff].budget }, note };
  if (!st.map) return { level: eff, native: null, note };
  let pick = null;
  for (let i = LEVELS.indexOf(eff); i >= 0 && !pick; i--) if (st.map[LEVELS[i]] !== undefined) pick = LEVELS[i];
  if (!pick) pick = LEVELS.find((l) => st.map[l] !== undefined);
  if (pick !== eff && !note) note = `this model has no "${eff}" setting, using "${pick}"`;
  const native = { where: st.where, key: st.key, value: st.map[pick] };
  if (st.safe && st.safe[pick] !== undefined) native.safe = st.safe[pick];
  return { level: pick, native, note };
}

// ---------------------------------------------------------------- per-model effort words
// Models name their levels differently ("none", "minimal", "max"...). When the proxy knows which words a model takes,
// it sends the closest one. It knows them from, in order: what the model's own error message said (learned),
// "efforts" in models.json, and OpenRouter's published model list.
const WORD_RANK = { none: 0, off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };
const LEVEL_RANK = { off: 0, minimal: 1, low: 2, medium: 3, high: 4, extra: 5, max: 6 };
const EFFORTS_OF = {}; // from models.json
const learnedEfforts = new Map(); // from error messages, until restart
let orReasoning = null; // OpenRouter model id -> its "reasoning" object (or null for a model that doesn't reason)

function wordsFor(model) {
  if (learnedEfforts.has(model)) return learnedEfforts.get(model);
  if (EFFORTS_OF[model]) return EFFORTS_OF[model];
  if (!isOR(model) || !orReasoning || !orReasoning.has(upstreamId(model))) return null;
  const r = orReasoning.get(upstreamId(model));
  if (!r) return []; // not a reasoning model: send no setting at all
  let words = Array.isArray(r.supported_efforts) ? r.supported_efforts.filter(Boolean) : Object.keys(WORD_RANK).filter((w) => w !== 'off');
  words = words.filter((w) => w !== 'none');
  return r.mandatory ? words : ['none', ...words];
}

// Off -> the model's off word, or its lowest setting. Other levels -> same or next lower word, never "off".
function fitWord(level, words) {
  const known = words.map((w) => String(w).toLowerCase()).filter((w) => WORD_RANK[w] !== undefined).sort((x, y) => WORD_RANK[x] - WORD_RANK[y]);
  if (!known.length) return null;
  const on = known.filter((w) => WORD_RANK[w] > 0);
  if (level === 'off' || !on.length) return known[0];
  const under = on.filter((w) => WORD_RANK[w] <= LEVEL_RANK[level]);
  return under.length ? under[under.length - 1] : on[0];
}

// Reads the accepted words out of an error such as "Input should be 'none' or 'high'".
function parseEfforts(message, sent) {
  const text = String(message || '');
  if (!/effort/i.test(text)) return null;
  const m = /supported|allowed|accepted|valid|expected|permitted|must be|should be|one of/i.exec(text);
  if (!m) return null;
  const found = text.slice(m.index).toLowerCase().match(/\b(none|off|minimal|low|medium|high|xhigh|max)\b/g) || [];
  const words = [...new Set(found)].filter((w) => w !== sent);
  return words.length ? words : null;
}

// The effort info for a model, or null when no level applies. THINKING=off counts as level "off"
// for models whose off switch is an effort value (the thinking flags don't work on them).
function infoFor(model, level) {
  const styleName = styleFor(model);
  const style = STYLES[styleName];
  const words = wordsFor(model);
  let l = level;
  if (l === 'default' && CONFIG.thinking === 'off' && (style.offValue !== undefined || words)) l = 'off';
  if (l === 'default') return null;
  const info = resolveEffort(styleName, l);
  if (!words || style.budget) return info;
  const value = fitWord(l, words);
  if (value === null) return { level: l, native: null, note: '' };
  const where = style.where || (isOR(model) ? 'reasoning' : 'top');
  const key = style.key || (isOR(model) ? 'effort' : 'reasoning_effort');
  const same = value === l || (l === 'off' && WORD_RANK[value] === 0) || (l === 'extra' && value === 'xhigh');
  return { level: l, native: { where, key, value }, note: same ? '' : `this model takes "${value}" for "${l}"` };
}

const CONFIG = {
  port: intEnv('PORT', 8080),
  nimKey: (env.NIM_API_KEY || '').trim(),
  keys: (env.NIM_API_KEYS || env.NIM_API_KEY || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean), // several keys = rotation
  preset: (env.DEFAULT_PRESET || 'gritty').trim().toLowerCase(), // plain | gritty | longform | your own in presets.json
  pinRules: !/^(0|false|off|no)$/i.test((env.PIN_RULES || '').trim()), // re-pin rule-like lines of the card at the end
  refusalRetry: !/^(0|false|off|no)$/i.test((env.REFUSAL_RETRY || '').trim()), // non-streaming only
  presetsFile: env.PRESETS_FILE || path.join(__dirname, 'presets.json'),
  clientKey: (env.CLIENT_AUTH_KEY || '').trim(),
  baseUrl: (env.NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1').trim().replace(/\/+$/, ''),
  // OpenRouter (optional): models typed as or/<openrouter id>, e.g. or/google/gemma-4-31b-it:free
  orKeys: (env.OPENROUTER_API_KEYS || env.OPENROUTER_API_KEY || '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean),
  orMaxTokens: Number(env.OPENROUTER_MAX_TOKENS) > 0 ? Math.floor(Number(env.OPENROUTER_MAX_TOKENS)) : 4096,
  orBaseUrl: (env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').trim().replace(/\/+$/, ''),
  reasoning: (env.REASONING || 'show').trim().toLowerCase(), // show | hide | passthrough
  thinking: (env.THINKING || 'on').trim().toLowerCase(), // on | off | default
  effort: parseLevel(env.REASONING_EFFORT || 'default'), // default | off | low | medium | high | extra | max
  reasoningTag: (env.REASONING_TAG || 'think').trim().replace(/[^a-z0-9_-]/gi, '') || 'think',
  minMaxTokens: intEnv('MIN_MAX_TOKENS', 8192, 0), // 0 disables
  timeoutMs: intEnv('UPSTREAM_TIMEOUT_MS', 300000, 1000),
  stallMs: intEnv('STREAM_STALL_MS', 120000, 1000),
  maxBodyBytes: intEnv('MAX_BODY_MB', 25, 1) * 1024 * 1024,
  rateLimitRetries: intEnv('RATE_LIMIT_RETRIES', 2, 0), // retries of the SAME model after an HTTP 429; 0 disables
  rateLimitMaxWaitMs: intEnv('RATE_LIMIT_MAX_WAIT_MS', 10000, 0), // longest single wait before a retry
  skipValidation: boolEnv('SKIP_VALIDATION'),
  logAllModels: boolEnv('LOG_ALL_MODELS'),
  // duo mode (planner + writer)
  autoDuo: boolEnv('AUTO_DUO'), // single-model requests get a planner too (PLANNER_MODEL, or the writer itself)
  plannerModel: (env.PLANNER_MODEL || '').trim(),
  plannerEffort: parseLevel(env.PLANNER_EFFORT || 'off'),
  plannerTimeoutMs: intEnv('PLANNER_TIMEOUT_MS', 20000, 1000),
  plannerCooldownMs: intEnv('PLANNER_COOLDOWN_MS', 180000, 0), // after a planner fails, skip that planner this long (0 = never skip)
  plannerChars: intEnv('PLANNER_CONTEXT_CHARS', 20000, 1000), // how much chat history the planner reads
  logBrief: boolEnv('LOG_BRIEF'), // print each planner brief in the log (off by default: prompts are never logged)
  modelsFile: env.MODELS_FILE || path.join(__dirname, 'models.json'),
};

if (!CONFIG.keys.length && !CONFIG.orKeys.length) {
  configProblems.push('NIM_API_KEYS is not set (put several keys separated by commas to rotate them; a single NIM_API_KEY also works). Add it in your host\'s variables (your key from build.nvidia.com). OPENROUTER_API_KEYS alone also works if you only use or/... models.');
}
if (!CONFIG.clientKey) {
  configProblems.push('CLIENT_AUTH_KEY is not set. Make up a password of 16+ characters, add it as a variable, and paste the same value into your client\'s API key field.');
} else if (CONFIG.clientKey.length < 16) {
  configProblems.push('CLIENT_AUTH_KEY is too short (needs 16+ characters). Anyone who guesses it can spend your NVIDIA quota.');
}
if (!['show', 'hide', 'passthrough'].includes(CONFIG.reasoning)) {
  configProblems.push(`REASONING must be show, hide or passthrough (got "${CONFIG.reasoning}").`);
}
if (!['on', 'off', 'default'].includes(CONFIG.thinking)) {
  configProblems.push(`THINKING must be on, off or default (got "${CONFIG.thinking}").`);
}
if (CONFIG.effort === null) {
  configProblems.push(`REASONING_EFFORT must be default, off, minimal, low, medium, high, extra or max (got "${env.REASONING_EFFORT}").`);
}
if (CONFIG.plannerEffort === null) {
  configProblems.push(`PLANNER_EFFORT must be default, off, minimal, low, medium, high, extra or max (got "${env.PLANNER_EFFORT}").`);
}
if (configProblems.length) {
  console.error(`[PROXY] nim-proxy v${VERSION} cannot start:`);
  for (const p of configProblems) console.error(`[PROXY]  - ${p}`);
  process.exit(1);
}

// ---------------------------------------------------------------- models.json

let RECOMMENDED = [];
let ALIASES = {};
const STYLE_OF = {}; // model id -> effort style name
try {
  const m = JSON.parse(fs.readFileSync(CONFIG.modelsFile, 'utf8'));
  if (Array.isArray(m.recommended)) RECOMMENDED = m.recommended.filter((x) => x && typeof x.id === 'string');
  if (m.aliases && typeof m.aliases === 'object') ALIASES = m.aliases;
  if (m.levels && typeof m.levels === 'object') {
    for (const l of LEVELS) {
      const o = m.levels[l];
      if (!o || typeof o !== 'object') continue;
      if (Number.isInteger(o.max_tokens) && o.max_tokens > 0) LEVEL_CFG[l].max_tokens = o.max_tokens;
      if (Number.isInteger(o.budget) && o.budget > 0) LEVEL_CFG[l].budget = o.budget;
    }
  }
} catch (e) {
  console.error(`[MODELS] Could not read ${CONFIG.modelsFile}: ${e.message} (continuing without it)`);
}
for (const m of RECOMMENDED) {
  if (Array.isArray(m.efforts)) EFFORTS_OF[m.id] = m.efforts;
  if (m.effort_style === undefined) continue;
  if (STYLES[m.effort_style]) STYLE_OF[m.id] = m.effort_style;
  else console.error(`[MODELS] ${m.id}: unknown effort_style "${m.effort_style}" (use ${Object.keys(STYLES).join(', ')}). Ignoring it.`);
}
// ---------------------------------------------------------------- providers
// "or/<id>" goes to OpenRouter (the "or/" is dropped before sending); everything else goes to NVIDIA NIM.
const OR_PREFIX = 'or/';
const isOR = (m) => String(m || '').toLowerCase().startsWith(OR_PREFIX);
const upstreamId = (m) => (isOR(m) ? String(m).slice(OR_PREFIX.length) : m);
const PROVIDERS = {
  nim: { name: 'NVIDIA', baseUrl: CONFIG.baseUrl, keys: CONFIG.keys, idx: 0 },
  or: { name: 'OpenRouter', baseUrl: CONFIG.orBaseUrl, keys: CONFIG.orKeys, idx: 0 },
};
const providerOf = (m) => (isOR(m) ? PROVIDERS.or : PROVIDERS.nim);
const nextKey = (p) => p.keys[p.idx++ % p.keys.length]; // round-robin per provider
const OR_DAILY_RE = /per[- ]day|daily|free-models-per-day/i; // OpenRouter's daily cap on :free models: waiting won't help

const styleFor = (model) => STYLE_OF[model] || (isOR(model) ? 'openrouter' : 'none');

function resolveModel(name) {
  const n = String(name || '').trim();
  if (!n) return '';
  const key = Object.keys(ALIASES).find((k) => k.toLowerCase() === n.toLowerCase());
  return key ? String(ALIASES[key]) : n;
}

const plannerCooldown = new Map(); // planner model -> time (ms) until which it is skipped after a failure
const FALLBACKS = (env.FALLBACK_MODELS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map(resolveModel);

// ---------------------------------------------------------------- small helpers

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const CLIENT_KEY_HASH = sha256(CONFIG.clientKey);

const F = require('./filter');
const D = require('./duo');
const PRESETS = F.loadPresets(CONFIG.presetsFile);

function isAuthorized(req) {
  const h = String(req.headers['authorization'] || '');
  let token = '';
  if (/^bearer\s+/i.test(h)) token = h.replace(/^bearer\s+/i, '').trim();
  else token = String(req.headers['x-api-key'] || '').trim();
  if (!token) return false;
  return crypto.timingSafeEqual(sha256(token), CLIENT_KEY_HASH);
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-api-key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'x-proxy-model, x-proxy-fallback, x-proxy-effort, x-proxy-planner');
}

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extraHeaders || {}));
  res.end(body);
}

function sendError(res, status, message, code) {
  sendJson(res, status, {
    error: { message, type: status >= 500 ? 'proxy_error' : 'invalid_request_error', code: code || String(status) },
  });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        tooBig = true;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) reject(Object.assign(new Error(`Request body is larger than ${Math.round(limit / 1048576)} MB`), { status: 413 }));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function secs(ms) {
  return (ms / 1000).toFixed(1) + 's';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retry-After is either a number of seconds or an HTTP date. Returns ms, or null if absent/unreadable.
function parseRetryAfter(v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, Math.round(n * 1000));
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : null;
}

// ---------------------------------------------------------------- live model list

let live = null; // { ids:Set, list:[], at:number }
const LIVE_TTL_MS = 10 * 60 * 1000;

async function fetchLiveModels(force) {
  if (!CONFIG.keys.length) throw new Error('no NVIDIA keys are set');
  if (!force && live && Date.now() - live.at < LIVE_TTL_MS) return live;
  const r = await fetch(`${CONFIG.baseUrl}/models`, {
    headers: { Authorization: `Bearer ${CONFIG.keys[0]}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`NVIDIA answered HTTP ${r.status}`);
  const j = await r.json();
  const list = (j.data || []).map((m) => m && m.id).filter(Boolean);
  live = { ids: new Set(list), list, at: Date.now() };
  return live;
}

// OpenRouter's model list is public (no key needed).
async function fetchOrModels() {
  const r = await fetch(`${CONFIG.orBaseUrl}/models`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`OpenRouter answered HTTP ${r.status}`);
  const j = await r.json();
  const list = (j.data || []).filter((m) => m && m.id);
  orReasoning = new Map(list.map((m) => [m.id, m.reasoning || (Array.isArray(m.supported_parameters) && !m.supported_parameters.includes('reasoning') ? null : undefined)]));
  for (const [id, r] of orReasoning) if (r === undefined) orReasoning.delete(id); // nothing known about it
  return new Set(list.map((m) => m.id));
}

async function startupCheck() {
  if (CONFIG.skipValidation) {
    console.log('[MODELS] Startup check skipped (SKIP_VALIDATION is set).');
    return;
  }
  let data = null;
  let orIds = null;
  if (CONFIG.keys.length) {
    console.log('[MODELS] Asking NVIDIA which models are live right now...');
    try {
      data = await fetchLiveModels(true);
      console.log(`[MODELS] NVIDIA lists ${data.ids.size} models in total.`);
    } catch (e) {
      console.error(`[MODELS] Could not fetch NVIDIA's model list: ${e.message}`);
      console.error('[MODELS] The proxy still works; the check will retry on the next /v1/models request.');
    }
  }
  if (CONFIG.orKeys.length) {
    console.log('[MODELS] Asking OpenRouter which models are live right now...');
    try {
      orIds = await fetchOrModels();
      console.log(`[MODELS] OpenRouter lists ${orIds.size} models in total.`);
    } catch (e) {
      console.error(`[MODELS] Could not fetch OpenRouter's model list: ${e.message}`);
    }
  }
  if (!data && !orIds) return;
  const good = [];
  for (const m of RECOMMENDED) {
    const orModel = isOR(m.id);
    const set = orModel ? orIds : data && data.ids;
    if (!set) continue; // that provider is not set up (or could not be reached)
    const has = set.has(upstreamId(m.id));
    if (has) {
      good.push(m.id);
      console.log(`[MODELS]  ✓ ${m.id}${m.name ? '  (' + m.name + ')' : ''}`);
    } else {
      console.error(`[MODELS]  ✗ ${m.id}  - NOT on ${orModel ? "OpenRouter's" : "NVIDIA's"} list right now (removed or renamed). Don't use it.`);
    }
  }
  if (good.length) {
    console.log('[MODELS] Type one of the ✓ names above into your client\'s model field.');
  }
  for (const [alias, target] of Object.entries(ALIASES)) {
    const t = String(target).split('+')[0].replace(/:[A-Za-z-]+$/, '');
    const set = isOR(t) ? orIds : data && data.ids;
    if (!set) continue;
    const ok = set.has(upstreamId(t));
    console.log(`[MODELS]  alias "${alias}" -> ${target} ${ok ? '✓' : '✗ (target not live)'}`);
  }
  if (data && CONFIG.logAllModels) {
    console.log('[MODELS] Everything NVIDIA lists:');
    for (const id of [...data.list].sort()) console.log(`[MODELS]   ${id}`);
  } else if (data) {
    console.log('[MODELS] To see all of them, open /v1/models on this proxy, or set LOG_ALL_MODELS=true.');
  }
}

// ---------------------------------------------------------------- reasoning handling

const OPEN_RE = /<think(?:ing)?>/i;
const CLOSE_RE = /<\/think(?:ing)?>/i;

// Streaming remover for inline <think>...</think> blocks (tags may be split across chunks).
function makeThinkStripper() {
  let inside = false;
  let buf = '';
  let trimLead = false;

  function partialLen(text, tags) {
    const lt = text.lastIndexOf('<');
    if (lt < 0) return 0;
    const tail = text.slice(lt).toLowerCase();
    return tags.some((t) => t.length > tail.length && t.startsWith(tail)) ? tail.length : 0;
  }

  return {
    push(text) {
      buf += text;
      let out = '';
      for (;;) {
        if (!inside) {
          if (trimLead) {
            buf = buf.replace(/^\s+/, '');
            if (buf) trimLead = false;
          }
          const m = OPEN_RE.exec(buf);
          if (m) {
            out += buf.slice(0, m.index);
            buf = buf.slice(m.index + m[0].length);
            inside = true;
            continue;
          }
          const keep = partialLen(buf, ['<think>', '<thinking>']);
          out += buf.slice(0, buf.length - keep);
          buf = buf.slice(buf.length - keep);
          break;
        } else {
          const m = CLOSE_RE.exec(buf);
          if (m) {
            buf = buf.slice(m.index + m[0].length);
            inside = false;
            trimLead = true;
            continue;
          }
          const keep = partialLen(buf, ['</think>', '</thinking>']);
          buf = buf.slice(buf.length - keep);
          break;
        }
      }
      return out;
    },
    flush() {
      const out = inside ? '' : buf;
      buf = '';
      return out;
    },
  };
}

// Whole-message version for non-streaming replies.
function stripThinkFull(text) {
  let t = String(text);
  t = t.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>\s*/gi, '');
  if (!OPEN_RE.test(t) && CLOSE_RE.test(t)) t = t.replace(/^[\s\S]*?<\/think(?:ing)?>\s*/i, '');
  t = t.replace(/<think(?:ing)?>[\s\S]*$/i, '');
  return t;
}

function pickReasoning(obj) {
  const r = obj.reasoning_content !== undefined && obj.reasoning_content !== null ? obj.reasoning_content : obj.reasoning;
  return typeof r === 'string' ? r : '';
}

function isEmptyChoice(ch) {
  const d = ch.delta || {};
  const noText = d.content === undefined || d.content === null || d.content === '';
  return !ch.finish_reason && !d.role && !d.tool_calls && !d.function_call && noText;
}

function transformStreamChunk(obj, states, stats) {
  if (obj && obj.usage && obj.usage.completion_tokens) stats.completionTokens = obj.usage.completion_tokens;
  if (!obj || !Array.isArray(obj.choices)) return obj;
  const mode = CONFIG.reasoning;
  const open = `<${CONFIG.reasoningTag}>\n`;
  const close = `</${CONFIG.reasoningTag}>`;

  for (const ch of obj.choices) {
    const idx = ch.index || 0;
    let st = states.get(idx);
    if (!st) {
      st = { open: false, stripper: mode === 'hide' ? makeThinkStripper() : null };
      states.set(idx, st);
    }
    if (ch.finish_reason) {
      stats.finish = ch.finish_reason;
      st.done = true;
    }
    const d = ch.delta;
    if (!d) continue;

    const r = pickReasoning(d);
    if (r) stats.reasoning += r.length;
    const c = typeof d.content === 'string' ? d.content : '';

    if (mode === 'passthrough') {
      stats.content += c.length;
      continue;
    }

    delete d.reasoning_content;
    delete d.reasoning;

    if (mode === 'hide') {
      let visible = c ? st.stripper.push(c) : '';
      if (ch.finish_reason) visible += st.stripper.flush();
      if (typeof d.content === 'string' || visible) d.content = visible;
      stats.content += visible.length;
    } else {
      // show: fold reasoning into the content, wrapped in <think> tags
      let out = '';
      if (r) {
        if (!st.open) {
          out += open;
          st.open = true;
        }
        out += r;
      }
      if (c) {
        if (st.open) {
          out += `\n${close}\n\n`;
          st.open = false;
        }
        out += c;
        stats.content += c.length;
      }
      if (ch.finish_reason && st.open) {
        out += `\n${close}`;
        st.open = false;
      }
      if (r || c || out) d.content = out;
    }
  }

  if (mode === 'hide' && obj.choices.length > 0 && !obj.usage && obj.choices.every(isEmptyChoice)) return null;
  return obj;
}

function transformFull(obj, stats) {
  if (obj && obj.usage && obj.usage.completion_tokens) stats.completionTokens = obj.usage.completion_tokens;
  if (!obj || !Array.isArray(obj.choices)) return obj;
  const mode = CONFIG.reasoning;
  for (const ch of obj.choices) {
    if (ch.finish_reason) stats.finish = ch.finish_reason;
    const m = ch.message;
    if (!m) continue;
    const r = pickReasoning(m);
    if (r) stats.reasoning += r.length;
    if (mode === 'passthrough') {
      stats.content += typeof m.content === 'string' ? m.content.length : 0;
      continue;
    }
    delete m.reasoning_content;
    delete m.reasoning;
    let content = typeof m.content === 'string' ? m.content : '';
    if (mode === 'hide') content = stripThinkFull(content);
    stats.content += content.length; // the model's own reply text, without our <think> wrapper
    if (mode === 'show' && r.trim()) {
      content = `<${CONFIG.reasoningTag}>\n${r.trim()}\n</${CONFIG.reasoningTag}>\n\n${content}`;
    }
    if (typeof m.content === 'string' || content) m.content = content;
  }
  return obj;
}

// ---------------------------------------------------------------- upstream error text

function extractMessage(text) {
  let msg = String(text || '').trim();
  try {
    const j = JSON.parse(msg);
    const cand =
      (j && j.error && (j.error.message || (typeof j.error === 'string' ? j.error : null))) ||
      (j && (j.detail || j.message || j.title));
    if (cand) msg = typeof cand === 'string' ? cand : JSON.stringify(cand);
  } catch (_) {
    /* not JSON, keep raw text */
  }
  return msg.replace(/\s+/g, ' ').slice(0, 400) || '(empty response)';
}

function goodNamesHint() {
  const names = live ? RECOMMENDED.filter((m) => live.ids.has(m.id)).map((m) => m.id) : RECOMMENDED.map((m) => m.id);
  return names.length ? ` Names that were live at startup: ${names.join(', ')}.` : '';
}

// ---------------------------------------------------------------- chat handler

let reqCounter = 0;
const noThinkingFlags = new Set(); // models that rejected our thinking flags (remembered until restart)
let orTried = false; // OpenRouter's model details were already requested
const noEffort = new Map(); // "model|key=value" -> 'safe' (use the fallback value) or 'none' (leave it out); remembered until restart
const warnedNoStyle = new Set();

// opts.flags: add the thinking on/off flags. opts.effort: add the model's own effort setting
// (true = preferred value, 'safe' = the named fallback value, false = leave it out).
// opts.bump: raise a low max_tokens. level: a requested effort level, or 'default' for none.
function buildPayload(body, model, opts, level) {
  const payload = Object.assign({}, body, { model: upstreamId(model) });
  const tweaks = [];
  const eff = infoFor(model, level);
  const mode = eff ? (eff.level === 'off' ? 'off' : 'on') : CONFIG.thinking;
  const clientKwargs = payload.chat_template_kwargs !== undefined; // if the client set its own, leave them alone

  if (opts.flags && mode !== 'default' && !clientKwargs && !STYLES[styleFor(model)].noFlags) {
    const on = mode === 'on';
    payload.chat_template_kwargs = { thinking: on, enable_thinking: on };
    tweaks.push(`thinking=${mode}`);
  }
  if (opts.effort && eff && eff.native && !clientKwargs) {
    const n = eff.native;
    const value = opts.effort === 'safe' && n.safe !== undefined ? n.safe : n.value;
    if (n.where === 'kwargs') {
      payload.chat_template_kwargs = Object.assign({}, payload.chat_template_kwargs, { [n.key]: value });
      tweaks.push(`${n.key}=${value}`);
    } else if (n.where === 'reasoning') {
      payload.reasoning = Object.assign({}, payload.reasoning && typeof payload.reasoning === 'object' ? payload.reasoning : {}, { [n.key]: value });
      tweaks.push(`reasoning.${n.key}=${value}`);
    } else if (payload[n.key] === undefined) {
      payload[n.key] = value;
      tweaks.push(`${n.key}=${value}`);
    }
  }
  if (opts.bump && mode === 'on' && CONFIG.minMaxTokens > 0) {
    let floor = eff ? LEVEL_CFG[eff.level].max_tokens : CONFIG.minMaxTokens;
    if (eff && eff.native && STYLES[styleFor(model)].budget) floor = Math.max(floor, eff.native.value + 2048); // leave room for the answer
    const cur = Number(payload.max_tokens);
    if (!Number.isFinite(cur) || cur < floor) {
      payload.max_tokens = floor;
      tweaks.push(`max_tokens ${Number.isFinite(cur) ? cur : 'unset'}->${floor}`);
    }
  }
  // Without max_tokens OpenRouter holds credit for the model's largest possible reply, and a small balance gets a 402.
  if (isOR(model) && !(Number(payload.max_tokens) > 0) && !(Number(payload.max_completion_tokens) > 0)) {
    payload.max_tokens = CONFIG.orMaxTokens;
    tweaks.push(`max_tokens unset->${CONFIG.orMaxTokens}`);
  }
  return { payload, tweaks, eff };
}

async function handleChat(req, res) {
  const id = ++reqCounter;
  const t0 = Date.now();

  let raw;
  try {
    raw = await readBody(req, CONFIG.maxBodyBytes);
  } catch (e) {
    return sendError(res, e.status || 400, e.message || 'Could not read request body');
  }
  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch (_) {
    return sendError(res, 400, 'Request body is not valid JSON.');
  }
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
    return sendError(res, 400, 'Request must include a "messages" array.');
  }

  // Effort level, strongest first: ":level" on the end of the model name, then the client's own
  // reasoning_effort field, then the REASONING_EFFORT setting.
  let requested = String(body.model || '').trim();
  let presetName = CONFIG.preset; // "model@gritty" picks a preset per request
  const pm = /@([A-Za-z0-9_-]+)/.exec(requested);
  if (pm) {
    presetName = pm[1].toLowerCase();
    requested = requested.replace(pm[0], '').trim();
  }
  // Model field: "writer[:level][+planner[:level]][@preset]". The "+planner" part switches duo mode on (see duo.js).
  const spec = D.parseSpec(requested, { parseLevel, aliases: ALIASES, resolveModel });
  if (spec.error) return sendError(res, 400, `[nim-proxy] ${spec.error}`);
  let level = spec.writer.level;
  requested = spec.writer.typed;
  body = Object.assign({}, body);
  const clientEffort = body.reasoning_effort !== undefined ? body.reasoning_effort : body.reasoning && typeof body.reasoning === 'object' ? body.reasoning.effort : undefined;
  const clientLevel = parseLevel(clientEffort);
  if (clientLevel !== null) {
    // We translate it for the model ourselves, so don't also forward the client's spelling.
    delete body.reasoning_effort;
    if (body.reasoning && typeof body.reasoning === 'object') {
      const rest = Object.assign({}, body.reasoning);
      delete rest.effort;
      if (Object.keys(rest).length) body.reasoning = rest;
      else delete body.reasoning;
    }
    if (level === null && clientLevel !== 'default') level = clientLevel;
  }
  if (level === null) level = CONFIG.effort;
  const primary = spec.writer.name;
  let plan = spec.planner; // { name, level, self } or null
  if (!plan && !spec.hadPlus && CONFIG.autoDuo) {
    const pn = CONFIG.plannerModel ? resolveModel(CONFIG.plannerModel) : primary;
    plan = { name: pn, level: null, self: pn === primary };
  }
  if (plan && (body.tools || body.functions)) {
    console.log(`[PLANNER ${id}] skipped: tool/function-calling requests go straight to the writer.`);
    plan = null;
  }
  if (!primary) {
    const example = RECOMMENDED[0] ? RECOMMENDED[0].id : 'deepseek-ai/deepseek-v4.1-flash';
    return sendError(res, 400, `No model name was sent. Put a real NVIDIA NIM model name in your client's model field, for example "${example}".${goodNamesHint()}`);
  }

  const wantStream = body.stream === true;
  const preset = PRESETS[presetName] || PRESETS.plain;
  if (!PRESETS[presetName]) console.error(`[WARN ${id}] unknown preset "${presetName}"; using plain.`);
  const origMessages = body.messages;
  let rules = CONFIG.pinRules && presetName !== 'plain' ? F.extractRules(origMessages) : ''; // dropped when a planner brief replaces it
  const ctx = { abortCtl: null, clientGone: false, stalled: false };
  res.on('close', () => {
    if (!res.writableEnded) {
      ctx.clientGone = true;
      if (ctx.abortCtl) ctx.abortCtl.abort();
    }
  });

  console.log(
    `[REQ ${id}] model=${primary}${requested !== primary ? ` (alias "${requested}")` : ''} stream=${wantStream} ${level !== 'default' ? `effort=${level}` : `thinking=${CONFIG.thinking}`} reasoning=${CONFIG.reasoning} messages=${body.messages.length}${plan ? ` planner=${plan.name}${plan.self ? ' (self)' : ''}` : ''}`
  );
  if (plan && live && !isOR(plan.name) && !live.ids.has(plan.name)) {
    console.error(`[WARN ${id}] planner "${plan.name}" is not on NVIDIA's model list as of the last check; it will probably be skipped.`);
  }
  if (live && !isOR(primary) && !live.ids.has(primary)) {
    console.error(`[WARN ${id}] "${primary}" is not on NVIDIA's model list as of the last check; it will probably fail.`);
  }

  async function sendUpstream(model, payload, key, timeoutMs) {
    const ctl = new AbortController();
    ctx.abortCtl = ctl;
    let timedOut = false;
    const limit = timeoutMs || CONFIG.timeoutMs;
    const prov = providerOf(model);
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, limit);
    try {
      const r = await fetch(`${prov.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: Object.assign({
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          Accept: payload.stream ? 'text/event-stream' : 'application/json',
        }, prov === PROVIDERS.or ? { 'X-Title': 'nim-proxy' } : {}),
        body: JSON.stringify(payload),
        signal: ctl.signal,
      });
      clearTimeout(timer);
      if (r.ok) return { ok: true, upstream: r, model };
      const text = await r.text().catch(() => '');
      return {
        ok: false,
        status: r.status,
        message: extractMessage(text),
        model,
        retryable: r.status === 429 || r.status === 404 || r.status >= 500 || (prov === PROVIDERS.or && r.status === 402), // 402 = out of credits: let a fallback take over
        retryAfterMs: parseRetryAfter(r.headers.get('retry-after')),
      };
    } catch (e) {
      clearTimeout(timer);
      if (ctx.clientGone) return { ok: false, status: 0, message: 'client disconnected', model, retryable: false };
      const why = timedOut
        ? `${prov.name} did not answer within ${Math.round(limit / 1000)}s`
        : `could not reach ${prov.name} (${(e.cause && e.cause.code) || e.message})`;
      return { ok: false, status: 0, message: why, model, retryable: true };
    }
  }

  // Waits, but gives up early if the client hangs up.
  async function pause(ms) {
    const end = Date.now() + ms;
    while (!ctx.clientGone && Date.now() < end) await sleep(Math.min(250, end - Date.now()));
  }

  // One upstream call. On 401/403/429 it rotates to the next key first, then waits and retries a few times on 429.
  // so (optional): { timeoutMs, rateRetries } override the defaults for this call (the planner uses them).
  async function send(model, payload, so) {
    so = so || {};
    const maxRetries = so.rateRetries !== undefined ? so.rateRetries : CONFIG.rateLimitRetries;
    const prov = providerOf(model);
    if (!prov.keys.length) {
      const hint = prov === PROVIDERS.or ? 'OPENROUTER_API_KEYS' : 'NIM_API_KEYS';
      return { ok: false, status: 0, message: `no ${prov.name} key is set on the proxy (add ${hint})`, model, retryable: true };
    }
    const isOrProv = prov === PROVIDERS.or;
    let key = nextKey(prov);
    let switched = 0;
    let best = null; // the key that can pay for the longest reply, when OpenRouter says how much each can afford
    let shrunk = false;
    for (let n = 0; ; ) {
      const r = await sendUpstream(model, payload, key, so.timeoutMs);
      if (r.ok || ctx.clientGone) return r;
      // 402 = this key or its account can't pay for the request. Keys can belong to different balances, so try the others.
      const noCredit = isOrProv && r.status === 402;
      if (noCredit) {
        const m = /can only afford (\d+)/i.exec(r.message || '');
        if (m && (!best || Number(m[1]) > best.tokens)) best = { key, tokens: Number(m[1]) };
      }
      if (([401, 403, 429].includes(r.status) || noCredit) && switched < prov.keys.length - 1) {
        switched++;
        key = nextKey(prov);
        console.error(`[KEY ${id}] ${model} answered ${r.status}; switching to the next ${prov.name} key (${switched}/${prov.keys.length - 1}).`);
        continue;
      }
      // No key can pay for the full length: ask once more for a reply the best key can afford.
      if (best && !shrunk && best.tokens >= 256) {
        shrunk = true;
        key = best.key;
        payload = Object.assign({}, payload, { max_tokens: best.tokens });
        console.error(`[KEY ${id}] No key can pay for the full reply; retrying with max_tokens ${best.tokens}.`);
        continue;
      }
      // OpenRouter's daily :free cap: every key has been tried and waiting a few seconds won't help.
      if (r.status === 429 && isOrProv && OR_DAILY_RE.test(r.message || '')) return r;
      if (r.status !== 429 || n >= maxRetries) return r;
      const wait = r.retryAfterMs !== null ? r.retryAfterMs : 2000 * (n + 1);
      if (wait > CONFIG.rateLimitMaxWaitMs) return r; // asked to wait too long: fail fast (or let a fallback take over)
      n++;
      switched = 0;
      console.error(`[RETRY ${id}] ${model} is rate limited (429). Waiting ${secs(wait)} then trying again (${n}/${maxRetries}).`);
      await pause(wait);
    }
  }

  // b / lv / so default to the writer's request; the planner passes its own.
  async function attempt(model, b, lv, so) {
    b = b || body;
    lv = lv === undefined ? level : lv;
    const result = await attemptInner(model, b, lv, so);
    const info = infoFor(model, lv);
    result.effort = info ? info.level + (result.sentSafe && info.native ? ` (sent as ${info.native.safe})` : '') : null;
    return result;
  }

  async function attemptInner(model, b, lv, so) {
    const flags = !noThinkingFlags.has(model);
    if (isOR(model) && !orReasoning && !orTried && CONFIG.orKeys.length) {
      orTried = true;
      try { await fetchOrModels(); } catch (e) { console.log(`[NOTE ${id}] could not read OpenRouter's model details (${e.message}); using standard levels.`); }
    }
    const info = infoFor(model, lv);
    if (info && info.note) console.log(`[NOTE ${id}] ${model}: ${info.note}.`);
    if (info && !info.native && !STYLE_OF[model] && info.level !== 'off' && !warnedNoStyle.has(model)) {
      warnedNoStyle.add(model);
      console.log(`[NOTE ${id}] ${model} has no effort_style in models.json, so "${lv}" only turns thinking on and sets a max_tokens floor.`);
    }
    const effKey = info && info.native ? `${model}|${info.native.key}=${info.native.value}` : null;
    const mem = effKey ? noEffort.get(effKey) : undefined;
    const effort = mem === 'none' ? false : mem === 'safe' ? 'safe' : true;
    const hasSafe = !!(info && info.native && info.native.safe !== undefined);
    const { payload, tweaks } = buildPayload(b, model, { flags, effort, bump: flags || isOR(model) }, lv);
    const sentSafe = effort === 'safe';
    if (tweaks.length) console.log(`[REQ ${id}] sending ${model} with: ${tweaks.join(', ')}`);
    const first = await send(model, payload, so);
    if (first.ok) first.sentSafe = sentSafe;
    if (first.ok || first.status !== 400 || !tweaks.length) return first;

    // If the refusal names the words this model does take, switch to the closest one and remember it.
    const sentWord = info && info.native && typeof info.native.value === 'string' ? info.native.value : null;
    const words = sentWord && effort === true ? parseEfforts(first.message, sentWord) : null;
    if (words) {
      learnedEfforts.set(model, words);
      console.log(`[NOTE ${id}] ${model} takes these effort words: ${words.join(', ')}. Using the closest one from now on (until the proxy restarts).`);
      const again = buildPayload(b, model, { flags, effort: true, bump: flags || isOR(model) }, lv);
      const retry = await send(model, again.payload, so);
      if (retry.ok || retry.status !== 400) return retry;
    }

    // A 400 might be the max_tokens bump not fitting, the effort setting, or the thinking flags.
    // Peel the tweaks off one at a time so one odd request can't switch a feature off for good.
    console.error(`[WARN ${id}] ${model} answered 400 ("${first.message}"); retrying with fewer tweaks.`);
    const steps = [{ flags, effort, bump: false }];
    if (effort === true && hasSafe) steps.push({ flags, effort: 'safe', bump: false });
    steps.push({ flags, effort: false, bump: false }, { flags: false, effort: false, bump: false });
    let seen = tweaks.join('|');
    let last = first;
    for (const step of steps) {
      const next = buildPayload(b, model, step, lv);
      const sig = next.tweaks.join('|');
      if (sig === seen) continue; // this step would send the same thing again
      seen = sig;
      last = await send(model, next.payload, so);
      if (last.ok) {
        last.sentSafe = step.effort === 'safe';
        if (flags && !step.flags) {
          noThinkingFlags.add(model);
          console.log(`[NOTE ${id}] ${model} works without the thinking flags. Sending it plain requests from now on (until the proxy restarts).`);
        } else if (step.effort === 'safe' && effort !== 'safe') {
          noEffort.set(effKey, 'safe');
          last.sentSafe = true;
          console.log(`[NOTE ${id}] ${model} rejected ${info.native.key}=${info.native.value}. Using ${info.native.key}=${info.native.safe} for "${info.level}" from now on (until the proxy restarts).`);
        } else if (effort && effKey && !step.effort) {
          noEffort.set(effKey, 'none');
          console.log(`[NOTE ${id}] ${model} rejected ${info.native.key}. Leaving that setting out from now on (until the proxy restarts).`);
        } else {
          console.log(`[NOTE ${id}] ${model} did not accept the raised max_tokens for this request, so it was sent with your original value. Everything else stays on.`);
        }
        return last;
      }
      if (last.status !== 400) return last;
    }
    return last;
  }

  // ---- duo mode: the planner reads the chat and writes a short private brief; the writer gets it below.
  // Any trouble (error, timeout, empty, refusal) just skips the planner: the writer answers alone, like normal.
  let brief = '';
  let plannerMs = 0;
  let plannerHeader = null;
  if (plan) {
    const t1 = Date.now();
    let skip = '';
    const coolUntil = plannerCooldown.get(plan.name) || 0;
    const wasCooling = Date.now() < coolUntil;
    if (wasCooling) skip = `it failed recently, so it sits out for another ${secs(coolUntil - Date.now())} (PLANNER_COOLDOWN_MS)`;
    else try {
      const pBody = {
        model: plan.name,
        messages: D.buildPlannerMessages(origMessages, { prompt: preset.planner, historyChars: CONFIG.plannerChars }),
        stream: false,
        max_tokens: 1024,
        temperature: 0.4,
      };
      // Typed after the planner's name wins. Otherwise PLANNER_EFFORT, but never harder than the writer's own level
      // (so a thinking slider turned down or off in the client also calms the planner).
      const pLevel = plan.level !== null ? plan.level : gentler(CONFIG.plannerEffort, level);
      const pr = await attempt(plan.name, pBody, pLevel, { timeoutMs: CONFIG.plannerTimeoutMs, rateRetries: 0 });
      if (!pr.ok) {
        skip = `${pr.status || 'no response'}: ${pr.message}`;
      } else {
        const obj = JSON.parse(await pr.upstream.text());
        const m = obj.choices && obj.choices[0] && obj.choices[0].message;
        const text = stripThinkFull(m && typeof m.content === 'string' ? m.content : '').trim();
        if (!text) skip = `it returned no text${obj.choices && obj.choices[0] && obj.choices[0].finish_reason === 'length' ? ' (ran out of tokens while thinking; try a lower PLANNER_EFFORT or ":low"/":off" on the planner)' : ''}`;
        else if (F.isRefusal(text)) skip = 'it refused';
        else brief = D.cleanBrief(text, 2500);
      }
    } catch (e) {
      skip = ctx.clientGone ? 'client disconnected' : `could not read its reply (${e.message})`;
    }
    plannerMs = Date.now() - t1;
    if (ctx.clientGone) {
      console.log(`[GONE ${id}] client disconnected while the planner ${plan.name} was working.`);
      return;
    }
    if (brief) {
      rules = ''; // the brief carries the rules now, so don't pin them twice
      plannerHeader = plan.name;
      console.log(`[PLANNER ${id}] ${plan.name} wrote a brief in ${secs(plannerMs)} (${brief.length} chars).`);
      if (plannerMs > 15000) console.log(`[HINT ${id}] That planner is slow (${secs(plannerMs)}). A smaller planner model, or ":off" after its name, is usually much faster.`);
      if (CONFIG.logBrief) console.log(`[BRIEF ${id}]\n${brief}`);
    } else {
      plannerHeader = 'skipped';
      if (!wasCooling && CONFIG.plannerCooldownMs > 0) plannerCooldown.set(plan.name, Date.now() + CONFIG.plannerCooldownMs);
      console.error(`[PLANNER ${id}] skipped: ${plan.name}: ${skip}. ${primary} will answer on its own.`);
    }
  }

  const candidates = [primary, ...FALLBACKS.filter((m) => m !== primary)];
  const inspect = !wantStream; // streamed replies go straight through; only full replies are cleaned/checked
  const retryOn = inspect && CONFIG.refusalRetry && presetName !== 'plain';
  let result = null;
  let lastRefusal = null;
  for (let i = 0; i < candidates.length; i++) {
    if (i > 0) console.error(`[FALLBACK ${id}] ${candidates[i - 1]} failed (${result.status || 'no response'}: ${result.message}). Trying ${candidates[i]}.`);
    for (let pass = 0; pass < (retryOn ? 2 : 1); pass++) {
      const built = F.buildMessages(origMessages, preset, rules, pass > 0);
      body.messages = brief ? D.injectBrief(built, brief) : built;
      result = await attempt(candidates[i]);
      if (!result.ok || ctx.clientGone || !inspect) break;
      const text = await result.upstream.text();
      let obj = null;
      try {
        obj = JSON.parse(text);
      } catch (_) {
        /* passed through below */
      }
      if (!obj) {
        result.rawText = text;
        break;
      }
      const st = { content: 0, reasoning: 0, finish: null, completionTokens: null };
      transformFull(obj, st);
      const m = obj.choices && obj.choices[0] && obj.choices[0].message;
      if (m && typeof m.content === 'string') {
        m.content = F.cleanReply(m.content);
        if (retryOn && F.isRefusal(m.content)) {
          console.error(`[REFUSAL ${id}] ${candidates[i]} refused${pass === 0 ? '; retrying with a firmer nudge' : ''}.`);
          lastRefusal = { ok: true, model: candidates[i], obj, stats: st, effort: null };
          result = { ok: false, status: 200, message: 'the model refused', model: candidates[i], retryable: true };
          continue;
        }
      }
      result.obj = obj;
      result.stats = st;
      break;
    }
    if (result.ok || ctx.clientGone || !result.retryable) break;
  }
  if (!result.ok && !ctx.clientGone && lastRefusal) result = lastRefusal; // everything refused: show the last reply (swipe/regenerate)

  if (!result.ok) {
    if (ctx.clientGone) {
      console.log(`[GONE ${id}] client disconnected before ${result.model} answered.`);
      return;
    }
    let status;
    let message;
    const s = result.status;
    const pv = providerOf(result.model);
    if (s === 401 || s === 403) {
      status = 502;
      message = pv === PROVIDERS.or
        ? `OpenRouter rejected every key stored on the proxy (HTTP ${s}). Check OPENROUTER_API_KEYS at openrouter.ai/keys.`
        : `NVIDIA rejected every NIM key stored on the proxy (HTTP ${s}). Generate fresh keys at build.nvidia.com and update NIM_API_KEYS.`;
    } else if (s === 402 && pv === PROVIDERS.or) {
      status = 502;
      message = `OpenRouter says the account is out of credits (HTTP 402) for ${result.model}: ${result.message}. A negative balance blocks even :free models until you add credits.`;
    } else if (s === 404) {
      status = 404;
      message = `${pv.name} says model "${result.model}" was not found: ${result.message}.${pv === PROVIDERS.nim ? goodNamesHint() : ''}`;
    } else if (s === 400 || s === 422 || s === 429) {
      status = s === 422 ? 400 : s;
      message = `${result.model}: ${pv.name} returned ${s}: ${result.message}`;
    } else {
      status = 502;
      message = `${result.model}: ${s ? pv.name + ' returned ' + s + ': ' : ''}${result.message}`;
    }
    console.error(`[FAIL ${id}] model=${result.model} status=${s || 'none'} after ${secs(Date.now() - t0)}: ${result.message}`);
    return sendError(res, status, `[nim-proxy] ${message}`, 'upstream_error');
  }

  const { upstream, model } = result;
  const headers = { 'x-proxy-model': model };
  if (model !== primary) headers['x-proxy-fallback'] = 'true';
  if (result.effort) headers['x-proxy-effort'] = result.effort;
  if (plannerHeader) headers['x-proxy-planner'] = plannerHeader;
  const ct = upstream ? String(upstream.headers.get('content-type') || '') : '';
  const stats = { content: 0, reasoning: 0, finish: null, completionTokens: null };

  try {
    if (result.obj) {
      Object.assign(stats, result.stats);
      sendJson(res, 200, result.obj, headers);
    } else if (result.rawText !== undefined) {
      res.writeHead(200, Object.assign({ 'Content-Type': ct || 'text/plain' }, headers));
      res.end(result.rawText);
    } else if (wantStream && ct.includes('text/event-stream')) {
      await pipeStream(ctx, upstream, res, headers, stats, id);
    } else {
      const text = await upstream.text();
      let obj = null;
      try {
        obj = JSON.parse(text);
      } catch (_) {
        /* pass through below */
      }
      if (!obj) {
        res.writeHead(200, Object.assign({ 'Content-Type': ct || 'text/plain' }, headers));
        res.end(text);
      } else {
        transformFull(obj, stats);
        sendJson(res, 200, obj, headers);
      }
    }
  } catch (e) {
    if (!ctx.clientGone) {
      console.error(`[FAIL ${id}] model=${model} broke while reading the reply: ${e.message}`);
      if (!res.headersSent) sendError(res, 502, `[nim-proxy] ${model}: connection to ${providerOf(model).name} broke (${e.message})`, 'upstream_error');
      else res.end();
    }
    return;
  }

  if (ctx.clientGone) {
    console.log(`[GONE ${id}] model=${model} client disconnected after ${secs(Date.now() - t0)}.`);
    return;
  }
  console.log(
    `[DONE ${id}] model=${model} ${secs(Date.now() - t0)}${plannerMs > 0 ? ` (planner ${secs(plannerMs)} + writer ${secs(Date.now() - t0 - plannerMs)})` : ''} reply=${stats.content} chars reasoning=${stats.reasoning} chars finish=${stats.finish || '?'}${stats.completionTokens ? ' tokens=' + stats.completionTokens : ''}`
  );
  if (stats.content === 0 && CONFIG.reasoning !== 'passthrough') {
    console.error(
      `[WARN ${id}] ${model} produced no reply text.${stats.finish === 'length' ? ' It ran out of max_tokens (probably spent on reasoning). Raise max tokens in your client or MIN_MAX_TOKENS here.' : ''}`
    );
  }
}

async function pipeStream(ctx, upstream, res, extraHeaders, stats, id) {
  res.writeHead(
    200,
    Object.assign(
      {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
      extraHeaders
    )
  );
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const states = new Map();
  let buf = '';
  let lastWrite = Date.now();
  let sawDone = false;
  let stallTimer = null;

  const write = (s) => {
    if (ctx.clientGone || res.writableEnded) return;
    lastWrite = Date.now();
    res.write(s);
  };
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      ctx.stalled = true;
      if (ctx.abortCtl) ctx.abortCtl.abort();
    }, CONFIG.stallMs);
  };
  const keepalive = setInterval(() => {
    if (Date.now() - lastWrite > 10000) write(': keepalive\n\n');
  }, 5000);

  // If NVIDIA ended the stream without a finish_reason, don't leave a <think> block open
  // or swallow text the hide-mode filter was holding back.
  let meta = null;
  const flushStates = () => {
    if (!meta || CONFIG.reasoning === 'passthrough') return;
    for (const [idx, st] of states) {
      if (st.done) continue;
      st.done = true;
      let text = '';
      if (st.stripper) text = st.stripper.flush();
      else if (st.open) text = `\n</${CONFIG.reasoningTag}>`;
      if (text) {
        write(`data: ${JSON.stringify(Object.assign({}, meta, { choices: [{ index: idx, delta: { content: text }, finish_reason: null }] }))}\n\n`);
        stats.content += st.stripper ? text.length : 0;
      }
    }
  };

  const handleEvent = (event) => {
    for (const line of event.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      if (payload === '[DONE]') {
        flushStates();
        sawDone = true;
        write('data: [DONE]\n\n');
        continue;
      }
      let obj;
      try {
        obj = JSON.parse(payload);
      } catch (_) {
        write(`${line}\n\n`);
        continue;
      }
      if (obj && obj.id) meta = { id: obj.id, object: obj.object, created: obj.created, model: obj.model };
      const out = transformStreamChunk(obj, states, stats);
      if (out) write(`data: ${JSON.stringify(out)}\n\n`);
    }
  };

  armStall();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armStall();
      buf += decoder.decode(value, { stream: true }).replace(/\r/g, '');
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const event = buf.slice(0, i);
        buf = buf.slice(i + 2);
        handleEvent(event);
      }
    }
    if (buf.trim()) handleEvent(buf);
    if (!sawDone) {
      flushStates();
      write('data: [DONE]\n\n');
    }
  } catch (e) {
    if (!ctx.clientGone) {
      const msg = ctx.stalled ? `no data from the provider for ${Math.round(CONFIG.stallMs / 1000)}s` : e.message;
      console.error(`[FAIL ${id}] stream broke: ${msg}`);
      write(`data: ${JSON.stringify({ error: { message: `[nim-proxy] stream from the provider broke: ${msg}`, type: 'upstream_error' } })}\n\n`);
      write('data: [DONE]\n\n');
    }
  } finally {
    clearInterval(keepalive);
    clearTimeout(stallTimer);
    if (!res.writableEnded) res.end();
  }
}

// ---------------------------------------------------------------- other routes

async function handleModels(res) {
  let ids = [];
  if (CONFIG.keys.length) {
    try {
      ids = (await fetchLiveModels(false)).list;
    } catch (e) {
      if (live) ids = live.list;
      else ids = RECOMMENDED.map((m) => m.id).filter((m) => !isOR(m));
    }
  }
  const orFirst = CONFIG.orKeys.length ? RECOMMENDED.map((m) => m.id).filter(isOR) : [];
  const first = [...RECOMMENDED.map((m) => m.id).filter((m) => ids.includes(m)), ...orFirst];
  const rest = ids.filter((m) => !first.includes(m)).sort();
  const all = [...first, ...rest, ...Object.keys(ALIASES)];
  sendJson(res, 200, {
    object: 'list',
    data: all.map((mid) => ({ id: mid, object: 'model', created: 0, owned_by: isOR(mid) ? 'openrouter' : mid.split('/')[0] || 'nvidia' })),
  });
}

// Public URLs get scanned by bots; don't let rejected requests flood the log.
let lastAuthLog = 0;
let authSuppressed = 0;
function logAuthReject(req, url) {
  const now = Date.now();
  if (now - lastAuthLog < 30000) {
    authSuppressed++;
    return;
  }
  console.error(`[AUTH] rejected ${req.method} ${url.pathname}: missing or wrong key${authSuppressed ? ` (+${authSuppressed} more since the last [AUTH] line)` : ''}`);
  lastAuthLog = now;
  authSuppressed = 0;
}

async function route(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  const url = new URL(req.url, 'http://localhost');
  let p = url.pathname.replace(/\/+$/, '') || '/';
  if (p === '/v1') p = '/';
  else if (p.startsWith('/v1/')) p = p.slice(3);

  if (req.method === 'GET' && (p === '/' || p === '/health')) {
    return sendJson(res, 200, {
      status: 'ok',
      name: 'nim-proxy',
      version: VERSION,
      uptime_seconds: Math.round(process.uptime()),
      reasoning: CONFIG.reasoning,
      thinking: CONFIG.thinking,
      effort: CONFIG.effort,
      fallback_models: FALLBACKS.length,
      auto_duo: CONFIG.autoDuo,
      rate_limit_retries: CONFIG.rateLimitRetries,
    });
  }

  if (!isAuthorized(req)) {
    logAuthReject(req, url);
    return sendError(res, 401, 'Wrong or missing API key. In your client, set the API key to the proxy\'s CLIENT_AUTH_KEY value (not your NVIDIA key).', 'invalid_api_key');
  }

  if (req.method === 'GET' && p === '/models') return handleModels(res);
  if (req.method === 'POST' && p === '/chat/completions') return handleChat(req, res);
  return sendError(res, 404, `Unknown route ${req.method} ${url.pathname}. Use POST /v1/chat/completions.`, 'not_found');
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    console.error('[ERROR] unhandled:', (e && e.stack) || e);
    if (!res.headersSent) sendError(res, 500, 'Internal proxy error', 'proxy_error');
    else if (!res.writableEnded) res.end();
  });
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000; // must be longer than keepAliveTimeout or idle connections get cut mid-request

process.on('unhandledRejection', (e) => console.error('[ERROR] unhandled rejection:', (e && e.stack) || e));
process.on('SIGTERM', () => {
  console.log('[PROXY] SIGTERM received: finishing requests already in progress (up to 25s), then exiting.');
  server.close(() => process.exit(0));
  if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  setTimeout(() => process.exit(0), 25000).unref();
});

server.listen(CONFIG.port, '0.0.0.0', () => {
  console.log(`[PROXY] nim-proxy v${VERSION} listening on port ${CONFIG.port}`);
  console.log(`[PROXY] NVIDIA endpoint: ${CONFIG.baseUrl}${CONFIG.keys.length ? ` (${CONFIG.keys.length} key${CONFIG.keys.length > 1 ? 's' : ''})` : ' (no keys set)'}`);
  console.log(`[PROXY] OpenRouter: ${CONFIG.orKeys.length ? `${CONFIG.orBaseUrl} (${CONFIG.orKeys.length} key${CONFIG.orKeys.length > 1 ? 's' : ''}); type or/<model id> to use it` : 'off (set OPENROUTER_API_KEYS to turn it on)'}`);
  console.log(`[PROXY] Reasoning output: ${CONFIG.reasoning} | thinking requests: ${CONFIG.thinking}${CONFIG.thinking === 'on' && CONFIG.minMaxTokens > 0 ? ` (max_tokens raised to at least ${CONFIG.minMaxTokens})` : ''}`);
  console.log(`[PROXY] Reasoning effort: ${CONFIG.effort === 'default' ? 'not set (add ":low", ":high", ":max"... to the model name, or set REASONING_EFFORT)' : `${CONFIG.effort} unless the model name or client says otherwise`}`);
  console.log(`[PROXY] Fallback models: ${FALLBACKS.length ? FALLBACKS.join(', ') : 'none (a failing model returns an error)'}`);
  console.log(`[PROXY] Duo mode: type writer+planner in the model field to use it${CONFIG.autoDuo ? `. AUTO_DUO is ON: single-model requests also get a planner (${CONFIG.plannerModel || 'the writer itself'}); add +none to skip` : ' (single-model requests are unchanged)'}. Planner effort: ${CONFIG.plannerEffort}`);
  console.log(`[PROXY] Rate limit (429): ${CONFIG.rateLimitRetries > 0 ? `retries the same model up to ${CONFIG.rateLimitRetries}x, waiting at most ${secs(CONFIG.rateLimitMaxWaitMs)} each time` : 'no retries'}`);
  console.log('[PROXY] Auth: required on everything except /health');
  startupCheck().catch((e) => console.error('[MODELS] check failed:', e.message));
});
