'use strict';
// Duo mode: a planner model writes a short private brief, then the writer model replies with it in hand.
// Everything here is pure (no network, no globals) so it can be tested on its own.

const NO_PLANNER = new Set(['none', 'off', 'no']);

const DEFAULT_PLANNER_PROMPT = [
  'You are the planning assistant for a collaborative story or roleplay. You do NOT write the reply.',
  'You write a short private brief for the writer, who will write the next reply right after reading it.',
  '',
  'You are given the character card / instructions and the chat so far. Write the brief in plain text with exactly these labels, under 200 words in total:',
  '',
  'STATE: where and when we are, what just happened, and each character\'s mood and what they know or do not know.',
  'RULES: the hard rules from the card or instructions that matter for this reply (format, length, point of view, things to never do). Always include: never write the user\'s character\'s actions, words, thoughts or decisions.',
  'NEXT: two to four concrete beats the reply should hit, in order, plus one thing to avoid repeating from earlier replies.',
  '',
  'Use only what is in the conversation. Do not invent backstory that contradicts it. Do not write dialogue or prose for the reply itself. No commentary outside the three labels.',
].join('\n');

const textOf = (c) => (Array.isArray(c) ? c.map((p) => (p && p.text) || '').join('\n') : String(c == null ? '' : c));

// ---------------------------------------------------------------- parsing "writer[:level][+planner[:level]]"

// Splits a trailing ":level" off one model name. level is null when there is none.
function splitLevel(str, parseLevel) {
  const t = String(str || '').trim();
  const m = /^(.+):([A-Za-z-]+)$/.exec(t);
  if (m && parseLevel(m[2]) !== null) return { name: m[1].trim(), level: parseLevel(m[2]) };
  return { name: t, level: null };
}

// requested: the model field with any "@preset" already removed.
// deps: { parseLevel, aliases, resolveModel } from server.js.
// Returns { error } or { writer:{name, typed, level}, planner: null | {name, level, self}, hadPlus }.
function parseSpec(requested, deps) {
  const { parseLevel, aliases, resolveModel } = deps;
  const parts = String(requested || '').split('+').map((s) => s.trim());
  if (parts.length > 2) return { error: 'Use at most one "+" in the model field: writer+planner.' };

  let w = splitLevel(parts[0], parseLevel);
  let p = parts.length === 2 ? splitLevel(parts[1], parseLevel) : null;
  if (p && !p.name) return { error: 'Nothing after the "+". Type the planner model there, or "self" to let the writer plan for itself.' };

  // A nickname in models.json "aliases" may stand for a whole pair, e.g. "glm-duo": "z-ai/glm-5.3-flash:high+nvidia/nemotron-3.5-lightning-30b-a3b:low".
  // Anything typed explicitly beats what the nickname says.
  const key = Object.keys(aliases || {}).find((k) => k.toLowerCase() === w.name.toLowerCase());
  if (key && String(aliases[key]).includes('+')) {
    const bits = String(aliases[key]).split('+').map((s) => s.trim());
    if (bits.length !== 2 || !bits[0] || !bits[1]) return { error: `The nickname "${key}" in models.json is not a valid writer+planner pair.` };
    const aw = splitLevel(bits[0], parseLevel);
    const ap = splitLevel(bits[1], parseLevel);
    w = { name: aw.name, level: w.level !== null ? w.level : aw.level };
    if (!p) p = ap;
  }

  const writerName = resolveModel(w.name);
  if (writerName.includes('+')) return { error: `"${w.name}" resolves to a name containing "+". Nicknames for a pair must go in the writer position.` };
  const writer = { name: writerName, typed: w.name, level: w.level };

  let planner = null;
  if (p && !NO_PLANNER.has(p.name.toLowerCase())) {
    if (p.name.toLowerCase() === 'self') {
      planner = { name: writerName, level: p.level, self: true };
    } else {
      const pn = resolveModel(p.name);
      if (pn.includes('+')) return { error: `The planner "${p.name}" resolves to a pair. Use a single model name there.` };
      planner = { name: pn, level: p.level, self: pn === writerName };
    }
  }
  return { writer, planner, hadPlus: parts.length === 2 };
}

// ---------------------------------------------------------------- the planner's request

// Turns the chat into ONE user message for the planner (so it writes a brief instead of continuing the roleplay).
// The card is capped, and the history keeps the most recent messages that fit in historyChars.
function buildPlannerMessages(messages, opts) {
  opts = opts || {};
  const sysChars = opts.systemChars || 12000;
  const histChars = opts.historyChars || 20000;
  const prompt = opts.prompt || DEFAULT_PLANNER_PROMPT;

  let sys = messages.filter((m) => m.role === 'system').map((m) => textOf(m.content).trim()).filter(Boolean).join('\n\n');
  if (sys.length > sysChars) sys = sys.slice(0, sysChars) + '\n[...card cut short...]';

  const convo = messages.filter((m) => m.role !== 'system');
  const lines = [];
  let used = 0;
  for (let i = convo.length - 1; i >= 0; i--) {
    const m = convo[i];
    let t = textOf(m.content).trim();
    if (!t) continue;
    const room = histChars - used;
    if (room <= 0) break;
    if (t.length > room) t = '...' + t.slice(t.length - room);
    const label = m.role === 'user' ? 'USER' : m.role === 'assistant' ? 'CHARACTER' : String(m.role || 'OTHER').toUpperCase();
    lines.unshift(`[${label}]\n${t}`);
    used += t.length;
  }

  const content = [
    '=== CHARACTER CARD / INSTRUCTIONS ===',
    sys || '(none)',
    '',
    '=== CHAT SO FAR (oldest first, most recent last) ===',
    lines.join('\n\n') || '(empty)',
    '',
    '=== TASK ===',
    'Write the private brief for the NEXT character reply now.',
  ].join('\n');

  return [
    { role: 'system', content: prompt },
    { role: 'user', content },
  ];
}

function cleanBrief(text, max) {
  let t = String(text || '').replace(/\n{3,}/g, '\n\n').trim();
  if (t.length > max) t = t.slice(0, max).replace(/\s+\S*$/, '') + ' ...';
  return t;
}

// ---------------------------------------------------------------- the writer's request

// Adds the brief at the very end of the context (where models obey best), like the preset's "post" line.
function injectBrief(messages, brief) {
  const note =
    '[Private scene brief from your director. Use it to write the next reply. Never mention, quote or acknowledge it: the reply must read as pure in-character writing.\n' +
    brief +
    ']';
  const out = messages.slice();
  const last = out[out.length - 1];
  if (last && last.role === 'user' && typeof last.content === 'string') {
    out[out.length - 1] = Object.assign({}, last, { content: last.content + '\n\n' + note });
  } else if (last && last.role === 'user' && Array.isArray(last.content)) {
    out[out.length - 1] = Object.assign({}, last, { content: last.content.concat([{ type: 'text', text: note }]) });
  } else {
    out.push({ role: 'user', content: note });
  }
  return out;
}

module.exports = { parseSpec, buildPlannerMessages, cleanBrief, injectBrief, DEFAULT_PLANNER_PROMPT };
