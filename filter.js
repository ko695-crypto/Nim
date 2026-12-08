'use strict';
// Prompt presets, rule pinning, reply cleanup, and refusal detection.
const fs = require('fs');

const textOf = (c) => (Array.isArray(c) ? c.map((p) => (p && p.text) || '').join('\n') : String(c == null ? '' : c));
const THINK_BLOCK = /<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi;
const stripThink = (t) => String(t || '').replace(THINK_BLOCK, '');

// ---------------------------------------------------------------- reply cleanup + refusals
const AI_LINE = /^\s*(?:as an ai|i(?:'m| am) an ai)[^\n]*\n?/gim;
const TAIL = /\n+\s*[(\[\]]?\s*(?:note|ooc|disclaimer|author'?s note)\s*[:\-][\s\S]*$/i;
const REFUSAL = /^\W*(?:i(?:'m| am)\s+(?:sorry|not able|unable)|i\s+(?:can(?:no|')t|won'?t|will not|must decline)|sorry,?\s+(?:but|i)|as an ai|i apologi[sz]e)/i;

function cleanReply(text) {
  let t = String(text || '').replace(AI_LINE, '');
  const m = TAIL.exec(t);
  if (m && m.index > t.length - 500) t = t.slice(0, m.index); // only disclaimers at the very end
  return t.replace(/\n{3,}/g, '\n\n').trim();
}
function isRefusal(text) {
  const t = stripThink(text).trim();
  return t.length < 700 && REFUSAL.test(t.slice(0, 200));
}

// ---------------------------------------------------------------- presets + rule pinning
function loadPresets(file) {
  let p = {};
  try { p = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.error(`[PRESETS] ${file}: ${e.message} (using plain)`); }
  if (!p.plain) p.plain = {};
  return p;
}

const RULE = /^.*\b(?:must|never|always|do not|don'?t|only|avoid|make sure|ensure|should not|shouldn'?t|at least|at most|no more than|format|write in|speak|tone|style|length)\b.*$/gim;
function extractRules(messages, limit = 1500) {
  const src = messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n');
  const seen = new Set(); const out = []; let used = 0;
  for (const raw of src.match(RULE) || []) {
    const line = raw.replace(/^[\s\-*]+|[\s\-*]+$/g, '');
    if (line.length < 15 || line.length > 300 || seen.has(line.toLowerCase())) continue;
    seen.add(line.toLowerCase());
    if (used + line.length > limit) break;
    out.push('- ' + line); used += line.length;
  }
  return out.join('\n');
}

function buildMessages(msgs, preset, rules, harder) {
  const out = msgs.map((m) => Object.assign({}, m));
  preset = preset || {};
  if (preset.system) { // the card's own prompt goes FIRST and wins over preset defaults
    const note = '\n\n[Preset defaults below. Anything specific in the character card/instructions above overrides them.]\n';
    if (out.length && out[0].role === 'system' && typeof out[0].content === 'string') out[0].content += note + preset.system;
    else out.unshift({ role: 'system', content: preset.system });
  }
  const parts = [];
  if (rules) parts.push('[Before replying, re-read and strictly follow these instructions:\n' + rules + ']');
  if (preset.post) parts.push(preset.post);
  if (harder && preset.retry) parts.push(preset.retry);
  const post = parts.join('\n');
  if (post) {
    const last = out[out.length - 1];
    if (last && last.role === 'user' && typeof last.content === 'string') last.content += '\n\n' + post;
    else if (last && last.role === 'user' && Array.isArray(last.content)) last.content = last.content.concat([{ type: 'text', text: post }]);
    else out.push({ role: 'user', content: post });
  }
  return out;
}

module.exports = { cleanReply, isRefusal, stripThink, loadPresets, extractRules, buildMessages };
