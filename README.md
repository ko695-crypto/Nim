# nim-proxy

A small proxy that lets OpenAI-style clients (Janitor AI, SillyTavern, Lorebary) talk to NVIDIA NIM.

- **No dependencies.** One `server.js`, Node 20+.
- **You type the real model name** (like `thinkingmachines/inkling-2-small`). No secret aliases, so a name always means what it says.
- **The log tells you which names are live.** At startup it asks NVIDIA for its model list and prints a ✓ or ✗ for each recommended model. Every request line shows the exact model used.
- **Reasoning works.** Thinking is requested from the model, and the reasoning is shown in `<think>` tags (or hidden, or passed through, your choice).
- **No silent model swapping.** If a model fails you get an error saying which one. Fallbacks are off unless you turn them on.
- **Reasoning effort is a dial.** Add `:minimal`, `:low`, `:medium`, `:high`, `:extra`, `:max` (or `:off`) to the model name to control how hard it thinks, so it doesn't burn through your tokens.
- **Rate limits are handled.** On a 429 the proxy waits a few seconds and retries the *same* model before giving up.
- **Duo mode (v1.4).** Type `writer+planner` in the model field and a second model plans each reply before the first one writes it. See "v1.4 additions" at the bottom.

## Quick start (Railway)

1. Put the project in a GitHub repo of your own, keeping the folder layout shown under "Project layout" below.
2. In Railway, point your service at that repo (Settings → Source). Your public domain and existing variables stay as they are.
3. Add two variables:
   - `NIM_API_KEY`: your key from <https://build.nvidia.com/> (API keys).
   - `CLIENT_AUTH_KEY`: a password you make up, **16+ characters**. The proxy refuses to start without it, so strangers can't spend your NVIDIA quota.
4. Wait for the deploy, then open the logs. You should see the model list with ✓ marks.
5. Optional but recommended: in the Railway service settings, set the **Healthcheck Path** to `/health`. Railway then only switches traffic to a new deploy once it answers, so a bad deploy (for example a mistyped variable) never replaces the working one.

## Project layout

```
Nim/
├── server.js        the proxy itself
├── duo.js           planner + writer (duo) mode
├── filter.js        presets, rule pinning, refusal handling
├── models.json      recommended models, effort styles, token floors, nicknames
├── presets.json     writing presets (gritty, longform, ...)
├── package.json     version and scripts (npm start, npm test)
├── .env.example     every setting you can add as a variable on Railway
├── .gitignore
├── README.md
└── test/
    ├── duo.js       tests for duo mode
    └── providers.js tests for NVIDIA + OpenRouter
```

Railway only needs everything outside `test/`. Variables are set in Railway, not in a file: `.env.example` is just a list of what exists.

## Janitor AI setup

| Field | Value |
|---|---|
| Proxy URL | `https://YOUR-DOMAIN/v1/chat/completions` |
| API key | your `CLIENT_AUTH_KEY` (**not** your NVIDIA key) |
| Model | a real name from the list below, e.g. `thinkingmachines/inkling-2-small`. Add `:low`, `:high`, `:max` etc. on the end to set reasoning effort (see below). |

After changing any of these, reload the Janitor page. It caches the old settings.

## Model names

Chat models with a free API endpoint on NVIDIA (list updated 2026-12-16):

| Type this in the model field | Model | Effort style |
|---|---|---|
| `thinkingmachines/inkling-2-small` | Inkling 2 Small (594B, 1M context) | `inkling` |
| `qwen/qwen4-35b-a3b` | Qwen4 35B (1M context) | none |
| `moonshotai/kimi-k3.1-pro` | Kimi K3.1 Pro (3T MoE, 1M context) | `effort` |
| `mistralai/mistral-large-4-1t-a52b` | Mistral Large 4 (1T MoE) | none |
| `z-ai/glm-5.3-flash` | GLM 5.3 Flash (320B MoE) | none |
| `minimaxai/minimax-m3.1-flash` | MiniMax M3.1 Flash | none |
| `stepfun-ai/step-5-preview` | Step 5 Preview (600B, 1M context) | `stepfun` |
| `nvidia/nemotron-3-ultra-550b-a55b` | Nemotron 3 Ultra (550B MoE, 1M context) | `budget` |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | Nemotron 3.5 Super VL (120B) | `budget` |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | Nemotron 3.5 Lightning (30B) | `budget` |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | Nemotron 3 Nano Omni (30B) | `budget` |
| `nvidia/nemotron-3.5-bolt-e4b` | Nemotron 3.5 Bolt E4B | `budget` |
| `poolside/laguna-xs-2.1` | Laguna XS 2.1 (33B MoE) | none |

Your own startup log marks each name ✓ or ✗ against NVIDIA's live list, so trust that over this table.

**Known gone:** `mistralai/mistral-nemotron` failed the startup check (NVIDIA no longer lists it).

**About Kimi K3.1 Pro:** NVIDIA's page now shows API code for it, but some accounts have had "Unauthorized" or 404 errors, and one report had it taking 60 to 120 seconds to start replying. Try it, but don't rely on it.

NVIDIA adds and removes models all the time, so treat the table as a snapshot and trust your own log:

- The startup log prints ✓ / ✗ for every model in `models.json`.
- `GET /v1/models` (with your key) returns NVIDIA's full live list, with the recommended ones first.
- Set `LOG_ALL_MODELS=true` to print the entire list in the startup log.
- If you request a name that isn't on NVIDIA's list, the log prints a warning and a 404 error tells you which names were live at startup.

To change the recommended list, edit `models.json` (`recommended`). You can also add `aliases` there (short name → real name) if a client only accepts certain names. It's empty by default.

## Reasoning

Reasoning models "think" before answering, and NVIDIA's models don't all report it the same way. This proxy handles the common cases:

- Models that send thinking in a separate `reasoning_content` / `reasoning` field.
- Models that put `<think>...</think>` inside the reply text.

Three settings control it:

| Variable | Values | What it does |
|---|---|---|
| `REASONING` | `show` (default), `hide`, `passthrough` | `show` puts the thinking at the top of the reply inside `<think>` tags. `hide` removes it. `passthrough` leaves the fields untouched (for clients like SillyTavern that read `reasoning_content` themselves). |
| `THINKING` | `on` (default), `off`, `default` | `on` asks the model to think (sends `chat_template_kwargs` with `thinking` and `enable_thinking` set to true). `off` asks it not to. `default` sends nothing and lets each model do its own thing. |
| `REASONING_EFFORT` | `default` (default), `off`, `minimal`, `low`, `medium`, `high`, `extra`, `max` | Effort level used when the model name has no `:level` and the client doesn't send one. See the section above. |
| `MIN_MAX_TOKENS` | number, default `8192`, `0` = off | With thinking on and no effort level, raises a low `max_tokens` to at least this. With an effort level, the level's own floor is used instead. `0` turns all raising off. Without this the thinking can use up the whole budget and you get an empty reply. |
| `REASONING_TAG` | default `think` | Tag name used by `show`. |

## Reasoning effort (low / high / extra / max)

Thinking tokens count against `max_tokens` and take time, so a model on full effort can spend most of its budget thinking. You can dial it down (or up) per request, **from any client**, by adding a level to the end of the model name:

| Type this | Meaning |
|---|---|
| `thinkingmachines/inkling-2-small:minimal` | barely think |
| `thinkingmachines/inkling-2-small:low` | think a little |
| `thinkingmachines/inkling-2-small:medium` | in between |
| `thinkingmachines/inkling-2-small:high` | think properly |
| `thinkingmachines/inkling-2-small:extra` | think harder ("extra high") |
| `thinkingmachines/inkling-2-small:max` | think as hard as the model allows |
| `thinkingmachines/inkling-2-small:off` | don't think at all (where the model allows it) |
| `thinkingmachines/inkling-2-small:default` | ignore any `REASONING_EFFORT` setting, behave as before |

The full ladder, lowest to highest, is `off`, `minimal`, `low`, `medium`, `high`, `extra`, `max`. The suffix is removed before the request goes to NVIDIA, and works with aliases (`short:high`).

Three places can set the level. The first one that is set wins:

1. **The model name suffix** (above). This is the one that works in Janitor AI, where the model field is the only thing you can type.
2. **The client's own `reasoning_effort` field.** SillyTavern's "Reasoning Effort" dropdown sends this. `min` counts as `minimal`, `xhigh` as `extra`, `none` as `off`, and `auto` means "no preference".
3. **The `REASONING_EFFORT` variable** on Railway: `default` (the default, nothing changes), `off`, `minimal`, `low`, `medium`, `high`, `extra` or `max`. Setting it takes over from `THINKING`, so you can set a low level for everything and only raise it with `:high` / `:max` when you want.

Every response carries an `x-proxy-effort` header with the level that was actually used, and each `[REQ]` log line shows it.

### What each level does

Models don't agree on how to ask for this, so each one in `models.json` has an `effort_style`:

| Level | `stepfun` | `effort` | `strength` | `budget` | no style | `inkling` |
|---|---|---|---|---|---|---|
| `off` | `none` | can't switch off, uses `low` | can't switch off, uses `low` | thinking off | thinking off | `minimal` (`low` if refused) |
| `minimal` | `minimal` | nothing lower, uses `low` | nothing lower, uses `low` | 256 thinking tokens | on | `minimal` (`low` if refused) |
| `low` | `low` | `low` | `low` | 1024 tokens | on | `low` |
| `medium` | `medium` | `medium` | `medium` | 2048 tokens | on | `medium` |
| `high` | `high` | `high` | `high` | 4096 tokens | on | `high` |
| `extra` | `xhigh` | `high` (its top) | `xhigh` | 8192 tokens | on | `xhigh` |
| `max` | `max` | `high` (its top) | `xhigh` (its top) | 16384 tokens | on | `max` |
| `max_tokens` raised to at least | 2048 / 4096 / 6144 / 8192 / 16384 / 32768 for minimal / low / medium / high / extra / max | | | | | |

If a model lacks a level, the proxy uses the nearest one it has (rounding down, or up when nothing lower exists) and says so with a `[NOTE]` line. The `x-proxy-effort` header shows what was really used.

Which models use which style, and how sure I am:

| Model | Style | Confidence |
|---|---|---|
| `thinkingmachines/inkling-2-small` | `inkling` | Fair. NVIDIA's self-hosting guide lists `minimal` to `max`; the hosted API reference lists `low` to `max`. `off` and `:minimal` send `minimal`, and the proxy falls back to `low` if it is refused. Not tested against the live endpoint. |
| the `nvidia/nemotron-3...` models | `budget` | Fair. The `reasoning_budget` setting is documented for the Nemotron 3 family. I'm assuming the 3.5 models behave the same. |
| `stepfun-ai/step-5-preview` | `stepfun` | Fair. NVIDIA's published schema leaves `reasoning_effort` out, but a live test of NVIDIA's endpoint (reported 2026-10-16) showed it accepts `none`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`. StepFun's own docs only list low / medium / high. Note: on this model the usual thinking flags are **not** an off switch (`enable_thinking: false` only hides the reasoning, it still gets generated and costs tokens), so the proxy doesn't send them and uses `reasoning_effort: none` for `:off` instead. |
| GLM, MiniMax, Mistral, Laguna, Qwen4 | none | I couldn't find a documented effort setting for these. `:off` / any level still toggles thinking and sets the token floor, but there is no "low" thinking for them. For these, `:off` is how you save tokens. |

**If a model rejects its effort setting** (a 400), the proxy retries without just that setting and keeps thinking on, then remembers that combination until restart. To give a model a style, add `"effort_style": "inkling"` (or `openrouter`, `stepfun`, `effort`, `strength`, `budget`, `deepseek`, `none`) to its entry in `models.json`. To change the token floors or budgets, edit `levels` there.

**What this can't do:** it can't force a model to stop thinking part-way. Effort and budget are requests the model follows; a model with no style can only be switched fully on or off.

## Reasoning basics

**If a model answers 400 to the extra settings**, the proxy peels them off one step at a time:

1. First it retries with the thinking flags but *without* the raised `max_tokens`. (A long chat plus a big `max_tokens` can simply not fit the model's context. That is a one-off, so thinking stays on for the next request.)
2. If that still fails, it retries plain. If plain works, the model is remembered as "doesn't take the thinking flags" and gets plain requests until the proxy restarts.

The same step-by-step peeling covers the effort setting: the order is raised `max_tokens`, then the effort setting, then the thinking flags. The log says what happened with a `[NOTE]` line.

**Known limits:**
- Thinking flags and effort settings are best effort. Models use different switches, and I couldn't test against NVIDIA's live service. A model that ignores the flags will just answer however it normally does.
- `hide` can't remove thinking from a *streamed* reply when the model only sends a closing `</think>` with no opening tag (the text has already gone out). Non-streamed replies handle this case.
- `show` makes every reply start with a `<think>` block, which also becomes part of your chat history in most clients. Use `hide` if that bothers you.

## Other settings

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8080` | Railway sets this for you. |
| `FALLBACK_MODELS` | none | Comma-separated real model names. Tried in order if the requested model fails (rate limit, server error, not found, or no response). The response header `x-proxy-model` and the log both name the model that actually answered. |
| `RATE_LIMIT_RETRIES` | `2` | After a 429 from NVIDIA, retry the same model this many times (`0` = off). Uses NVIDIA's `Retry-After` when it sends one, otherwise waits 2s, then 4s. |
| `RATE_LIMIT_MAX_WAIT_MS` | `10000` | Longest single wait before a retry. If NVIDIA asks for longer, the proxy doesn't wait and returns the 429 (or moves to a fallback model, if you set one). |
| `UPSTREAM_TIMEOUT_MS` | `300000` | How long to wait for NVIDIA to start answering. |
| `STREAM_STALL_MS` | `120000` | Cuts a stream that goes silent this long. |
| `MAX_BODY_MB` | `25` | Largest request accepted. |
| `NIM_BASE_URL` | `https://integrate.api.nvidia.com/v1` | |
| `SKIP_VALIDATION` | off | Skips the startup model check. |
| `LOG_ALL_MODELS` | off | Prints NVIDIA's whole model list at startup. |
| `MODELS_FILE` | `./models.json` | |

Number settings must be whole numbers. A typo like `UPSTREAM_TIMEOUT_MS=ten` stops the proxy at startup with a message instead of being quietly ignored.

## Endpoints

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | none | Is it up? Shows version and settings (never keys). Point Railway's Healthcheck Path here. |
| `GET /v1/models` | key | NVIDIA's live model list. |
| `POST /v1/chat/completions` | key | The chat endpoint. Streaming and non-streaming both work. |

Send the key as `Authorization: Bearer <CLIENT_AUTH_KEY>`. Your NVIDIA key stays on the server and never reaches the client.

## Reading the logs

| Log line | Meaning |
|---|---|
| `[MODELS] ✓ name` / `✗ name` | That model is / isn't on NVIDIA's list right now. |
| `[REQ 7] model=... stream=... ` | A request came in, and the exact model it will use. |
| `[REQ 7] sending ... with: thinking=on, reasoning_effort=high, max_tokens ...` | What the proxy added to the request. |
| `[DONE 7] model=... reply=N chars reasoning=N chars finish=...` | It worked. Shows how much reply text and reasoning came back. |
| `[WARN 7] ... produced no reply text` | The model returned only reasoning. If `finish=length`, it ran out of tokens. |
| `[FAIL 7] ... status=...` | The request failed. The same message is sent back to your client. |
| `[RETRY 7]` | NVIDIA said 429, the proxy is waiting and will retry the same model. |
| `[FALLBACK 7]` | A fallback model was used (only if `FALLBACK_MODELS` is set). |
| `[AUTH] rejected` | Someone used a wrong or missing `CLIENT_AUTH_KEY`. Shown at most every 30 seconds, with a count of the ones skipped, so bots can't flood your log. |

Prompts and replies are never logged, only names, sizes and timings.

## Troubleshooting

| Problem | Likely cause | Fix |
|---|---|---|
| Deploy keeps crashing, log says "cannot start" | `NIM_API_KEY` or `CLIENT_AUTH_KEY` missing, or the second is under 16 characters | Fix the variable. The log says which one. |
| 401 "Wrong or missing API key" | The key in your client doesn't match `CLIENT_AUTH_KEY` | Paste `CLIENT_AUTH_KEY` into the client's API key field. |
| 404 "model ... was not found" | NVIDIA removed or renamed it | Pick a ✓ name from the startup log. |
| 502 "NVIDIA rejected the NIM_API_KEY" | NVIDIA key expired or wrong | Make a new one at build.nvidia.com and update the variable. |
| 429 | NVIDIA's rate limit, and the automatic retries didn't clear it | Wait a bit, raise `RATE_LIMIT_RETRIES`, or set `FALLBACK_MODELS`. |
| Empty replies, `finish=length` in the log | Reasoning used all the tokens | Use a lower level (`:low`, or `:off`), raise max tokens in your client, or raise `MIN_MAX_TOKENS`. |
| "Failed to fetch" in Janitor | Janitor cached old proxy settings | Reload the Janitor page. |

## Tests

`npm test` runs two test files against fake servers (no network or API key needed):

- `test/duo.js`: duo mode (the planner and writer, the brief, cooldown, fallbacks).
- `test/providers.js`: the NVIDIA + OpenRouter setup (the `or/` prefix, key rotation, effort settings, 402 and daily-cap handling, mixed duo pairs).

These tests use a mock, so they can't prove how NVIDIA's real models behave. The first real deploy is the real test. If something misbehaves, the `[REQ]`, `[DONE]` and `[FAIL]` lines in your Railway log are the best thing to look at.

---

## v1.3 additions

**Key rotation.** Set `NIM_API_KEYS=key1,key2,key3` (comma-separated). Requests are spread round-robin; on 401/403/429 the proxy switches to the next key before waiting or failing. A single `NIM_API_KEY` still works.

**Presets** (`presets.json`). Each preset has `system` (appended AFTER the character card's own prompt, so the card wins), `post` (pinned at the end of the last user message) and `retry` (a firmer nudge used after a refusal).
- Default: `DEFAULT_PRESET=gritty`. Pick per request by typing the model as `minimaxai/minimax-m3.1-flash@gritty`, `@longform` or `@plain` (off).
- Combine with thinking effort: `thinkingmachines/inkling-2-small@gritty:high`, or `:off` to switch thinking off.

**Strict prompt following.** `PIN_RULES=true` (default) copies rule-like lines ("never", "always", "do not"...) from the card's system prompt and repeats them at the end of the context, where models obey them best.

**Lighter filter.** Non-streaming replies are cleaned (stray "As an AI" lines and trailing "Note:/OOC:" disclaimers are removed). If a model refuses, the proxy retries once with a firmer nudge, then falls through `FALLBACK_MODELS`. If every model refuses, the last reply is shown so you can swipe. Turn off with `REFUSAL_RETRY=false`. **Turn streaming OFF in JanitorAI for this to work**; streamed replies are passed straight through.

Tests: `npm test`.

---

## v1.4 additions: Duo mode (planner + writer)

Two models, two jobs, like a director and an actor. The **planner** reads the chat first and writes a short private brief (what just happened, who knows what, the card's hard rules, the next few beats). The **writer** then writes the reply you actually see, with that brief at the end of its context. You never see the brief.

**How to use it (works in Janitor AI, the model field is all you need):**

| Type this in the model field | What happens |
|---|---|
| `minimaxai/minimax-m3.1-flash` | Exactly as before. One call, no planner. |
| `minimaxai/minimax-m3.1-flash+nvidia/nemotron-3.5-lightning-30b-a3b` | Writer = MiniMax, planner = Nemotron Lightning. Two calls. |
| `minimaxai/minimax-m3.1-flash+self` | The same model plans for itself, only when you ask for it. |
| `minimaxai/minimax-m3.1-flash+none` | Force a single call (useful when `AUTO_DUO` is on). |

The first name is always the **writer**, the second the **planner**. It combines with everything else in the field:

```
minimaxai/minimax-m3.1-flash:high+nvidia/nemotron-3.5-lightning-30b-a3b:low@longform
```

- `:high` / `:low` set each model's own reasoning effort. Without one, the writer follows your normal settings, including the client's thinking slider (it sets the **writer**).
- The planner uses `PLANNER_EFFORT` (default `off`: a short structured brief doesn't need deep thinking, and thinking makes it much slower) and **never thinks harder than the writer**. Slider on `high`: the writer thinks hard, the planner stays at its own level. Slider on `off`: both stop thinking. An effort typed after the planner's name (`+nemotron:medium`) always wins.
- `@longform` (or any preset) still styles the **writer**, same as before.

**Nicknames.** A nickname in `models.json` (`aliases`) may stand for a whole pair, so phones don't have to type the long line:

```json
"aliases": { "fast-duo": "minimaxai/minimax-m3.1-flash:high+nvidia/nemotron-3.5-lightning-30b-a3b:low" }
```

Then just type `fast-duo`. Anything you type yourself beats the nickname (`fast-duo+self` uses the writer as its own planner).

**If the planner has any trouble** (error, timeout, empty reply, refusal) it is skipped and the writer answers alone, exactly like a normal request. The log says `[PLANNER n] skipped: ...`. A broken director never ruins the scene.

**Good to know**
- Streaming still works: only the planner step waits, then the writer streams as usual.
- The brief replaces rule pinning (`PIN_RULES`) for that request, since the planner already carries the rules. If the planner is skipped, rule pinning applies as normal.
- Every duo reply costs two upstream calls, so it is slower and uses twice the rate limit. Key rotation (`NIM_API_KEYS`) helps.
- Requests that use tool/function calling skip the planner.
- Duo replies carry an `x-proxy-planner` header with the planner's name, or `skipped`.
- The planner only reads the card plus the most recent chat (`PLANNER_CONTEXT_CHARS`, default 20000 characters), to stay fast and cheap.

| Variable | Default | Notes |
|---|---|---|
| `AUTO_DUO` | off | `true` = single-model requests also get a planner: `PLANNER_MODEL` if set, otherwise the writer itself. Add `+none` to skip it per request. |
| `PLANNER_MODEL` | none | Only used with `AUTO_DUO`. A real model name or a nickname. |
| `PLANNER_EFFORT` | `off` | The planner's top reasoning level when none is typed after its name. It is lowered to match the writer when the writer's level is lower. |
| `PLANNER_TIMEOUT_MS` | `20000` | A planner slower than this is dropped and the writer answers alone. |
| `PLANNER_COOLDOWN_MS` | `180000` | After a planner fails (timeout, error, empty, refusal) it is skipped for this long, so one slow planner doesn't add a wait to every message. `0` turns this off. |
| `PLANNER_CONTEXT_CHARS` | `20000` | How much recent chat the planner reads. |
| `LOG_BRIEF` | off | Prints each brief in the log so you can judge it while testing. Off by default, since prompts are otherwise never logged. |

**Changing what the planner writes.** Add a `"planner"` string to any preset in `presets.json` to replace the default planner instructions for that preset.

**Testing it.** `npm run test:duo` runs the proxy against a fake NIM server (no key needed). To judge quality for real, turn on `LOG_BRIEF=true`, swipe the same scene with and without `+planner`, and compare. The `x-proxy-planner` header and the `[PLANNER]` log lines tell you which was which.

**If it feels slow.** The `[DONE]` log line shows the split, e.g. `254.0s (planner 20.8s + writer 233.2s)`. The free NVIDIA endpoint is shared and queued, with no guaranteed response time, and it gets worse at busy hours. What you can control:
- **Pick a small, fast planner.** Models with few *active* parameters (the `a3b` / `e4b` ones) answer far quicker than the 120B-550B ones, and the planner only writes ~200 words.
- **Thinking costs the most.** A thinking writer can spend 80%+ of its tokens on reasoning. `:off` (or the slider on off/low) on the writer cuts that.
- **Give slow models a way out.** Set `FALLBACK_MODELS` to one or two fast models, and lower `UPSTREAM_TIMEOUT_MS` (try `120000`) so a stuck request fails over instead of waiting 5 minutes. For non-streaming requests this timer covers the whole reply, so don't set it too low.

## v1.6 additions: OpenRouter as a second provider

The proxy can now send requests to **OpenRouter** as well as NVIDIA NIM. Type `or/` in front of an OpenRouter model id and that request goes to OpenRouter; everything else still goes to NVIDIA exactly as before.

1. Make a key at openrouter.ai/keys and add it in Railway as `OPENROUTER_API_KEYS` (several keys separated by commas are rotated). `NIM_API_KEYS` stays as it is, or can be left out if you only use `or/` models.
2. Type the model like this in the model field: `or/deepseek/deepseek-v4.1-flash`. Effort suffixes work the same way: `or/deepseek/deepseek-v4.1-flash:off`.
3. It mixes with duo mode and fallbacks across providers, for example `or/deepseek/deepseek-v4.1-flash:off+nvidia/nemotron-3.5-super-vl-120b-a12b:minimal`, or `FALLBACK_MODELS=or/deepseek/deepseek-v4.1-flash,qwen/qwen4-35b-a3b`.

How thinking is controlled on OpenRouter: it has one unified setting, `reasoning.effort`. `:off` sends `none`; a model that must reason refuses that, and the proxy then sends `low` instead. `:minimal`, `:low`, `:medium`, `:high`, `:extra` (sent as `xhigh`) and `:max` map straight across. The NVIDIA-only thinking flags are never sent to OpenRouter.

**Free models on OpenRouter (the `:free` ones, like `or/google/gemma-4-31b-it:free`):**
- 20 requests a minute, and 50 a day (1,000 a day after buying $10 of credits once). Duo mode uses 2 requests per message.
- A second key or a second account does **not** raise those limits: OpenRouter counts them globally. Key rotation only helps with paid use.
- When the daily cap is hit the proxy tries each of your keys once, without waiting, then uses the fallback model.
- A negative credit balance blocks even free models (HTTP 402).

**Paid models** have no request cap from OpenRouter itself, so they avoid the queue errors you see with busy free NVIDIA models. The recommended list includes DeepSeek V4.1 Flash, GLM 5.4, Kimi K3.1 Pro and GLM 5.3 Flash (all paid; check the price on openrouter.ai before using them).

Log lines: the startup banner shows whether OpenRouter is on, `[KEY]` lines say which provider's key was switched, and a 402 reads "out of credits". Both providers count in `/v1/models`.

## v1.7: the proxy uses each model's own effort words

Type `:off`, `:low`, `:max` and so on for any model. The proxy sends the closest word that model takes:

- **OpenRouter models:** read from OpenRouter's published model list (including models that can't turn reasoning off, and models that don't reason).
- **NVIDIA models:** `:off` sends `reasoning_effort: "none"` plus the usual thinking-off flags. If the model refuses and its error names the words it does take, the proxy switches to the closest one and remembers it until restart. If the error names none, the setting is left out.
- **By hand (optional):** add `"efforts": ["none", "high"]` to a model's entry in `models.json`.

A model that silently ignores a word can't be detected this way.

## v1.7.1: keys with different credit

- A 402 (not enough credits) now moves on to the next OpenRouter key; the fallback answers only after every key was refused.
- If no key can pay for the full reply and OpenRouter says how many tokens one can afford, the proxy retries once with that length.
- When your client sends no `max_tokens`, OpenRouter gets 4096 (change with `OPENROUTER_MAX_TOKENS`), so it doesn't reserve credit for the model's largest possible reply.

