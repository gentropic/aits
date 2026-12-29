# Using a ChatGPT plan in aits: design note

Status: **option 1 built (2026-12-29), tested offline only; the first real sign-in is pending.** Written 2026-12-29
from OpenAI's docs as read that day; Arthur said yes the same day. What was built, what the docs said that this note
didn't, and what is still untested: [Built](#built-2026-12-29) at the end.

## The question

Could aits use Arthur's ChatGPT subscription for a model slot (GPT next to lfm3 and Haiku), the way Codex does?
Codex is Apache-2.0, but the licence covers the client code, not the service. What decides it is OpenAI's own policy.

## What OpenAI says (primary sources, read 2026-12-29)

- **There is an official route for open-source and locally hosted apps.** "Sign in with ChatGPT" (SIWC) has an optional
  *ChatGPT plan usage* capability. The overview says the docs cover "open-source and locally hosted apps"; a *paid or
  remotely hosted* app has to fill in an interest form first.
  <https://developers.openai.com/siwc/token-sharing-open-source>
- **OpenAI lists open-source integrations by name:** OpenClaw, OpenCode, Pi, T3. The help centre says "Supported
  open-source tools remain available to all ChatGPT users."
  <https://learn.chatgpt.com/docs/sign-in-with-chatgpt>,
  <https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites>
- **Registration is self-service, no secret.** The app starts with `client_id=dynamic_agent_client`, sends its own name
  (`agent_name_hint`, editable by the user on OpenAI's consent screen) and a stable `ext_agent_host_id` it persists, and
  gets back its own `oaiapp_...` client id to reuse. No partner key, no form.
  <https://developers.openai.com/siwc/token-sharing-open-source/sign-in>
- **Flow:** OAuth authorization code + PKCE (S256) with a loopback redirect on `127.0.0.1` (not `localhost`), e.g.
  `http://127.0.0.1:1455/auth/callback`. Scopes `openid profile email offline_access resource.invoke
  chatgpt.tokens.use.direct`, resource `https://api.openai.com/v1`. Access tokens last 1 h, refresh tokens 30 days and
  are renewed on each refresh. Store them 0600, never log them. No device-code flow is documented.
  <https://developers.openai.com/siwc/token-sharing-open-source/token-reference>
- **Endpoint is the public Responses API** (`POST https://api.openai.com/v1/responses`), models from `GET /v1/models`
  filtered to `visibility == "list"`. The docs say explicitly *not* to use `backend-api` endpoints.
  <https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference>
- **Preview limits:** `store: false` and `stream: true` required; no `temperature`, `max_output_tokens` or
  `previous_response_id` over HTTP; no hosted tools (image generation, file search, Code Interpreter, computer use,
  hosted MCP). Function tools are fine, which is all aits needs.
  <https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations>
- **Usage counts against the plan.** No new allowance, no per-token bill. Running out arrives as `response.failed` with
  `subscription_sharing_usage_limit_exceeded` / `..._unavailable`. Paying with credits after the limit is off by default.
- **UI asks:** a first-sign-in notice ("You're using your ChatGPT plan"), "Using ChatGPT plan" near the prompt with a
  "Manage usage" link to <https://chatgpt.com/settings/usage>, and limit errors pointing there.
  <https://developers.openai.com/siwc/ui-ux-guidelines>
- **Not found anywhere:** "personal use only", "no resale" or "no multi-user" rules for this path. (Business terms do
  forbid sharing credentials, which this design never does.)

aits is open source (MIT, public since 2026-12-29) and runs on the user's own machine, so it is in scope on both
counts. Shared servers or unattended jobs (cron on a home server) are a different case: keep plan usage to aits
running where its user is, unless OpenAI says otherwise.

Contrast, for the record: Anthropic allows the Claude subscription only in its own apps, which is why aits pays for
Haiku with an API key.

## Options

1. **SIWC in aits (recommended).** A real model slot, e.g. `gpt` / `chatgpt:<model>`.
   - `aits login chatgpt`: start a loopback listener on 127.0.0.1, open the browser, PKCE, store
     `{client_id, ext_agent_host_id, refresh_token}` in `~/.config/aits/keys/chatgpt.json` (0600); refresh the access
     token in memory when it is near expiry. `aits logout chatgpt` deletes the file.
   - A new adapter `src/models/responses.js`: the existing `openai.js` speaks Chat Completions; SIWC needs the Responses
     API with streaming (SSE) and `store: false`, so aits keeps the whole transcript itself, as it already does. Map our
     4 tools to function tools, normalise back to `{msg, finish, usage}`.
   - Cost: plan usage shows as "plan" in the status line, not dollars; the $1/day cap doesn't apply (like lfm3), and a
     limit error stops the run with the "Manage usage" link. Background/MCP runs: ask Arthur whether they may spend
     plan usage at all (default: no, interactive only).
   - Size guess: login ~150 lines, adapter ~200, tests with a recorded SSE stream.
   - The model call goes from the host like Haiku's does; nothing changes in the sandbox or its network rules.
2. **Codex as a backend** (`codex exec` / `codex app-server`). Codex does the login and the calls, so aits never sees a
   token. But Codex brings its own agent loop and tools: it's a "hand this task to Codex" command, not a model slot,
   and it competes with the unharness idea rather than serving it. Cheap to add later as an `!`-style escape hatch.
3. **Reading Codex's `~/.codex/auth.json`, or calling `backend-api`.** No. The same rule as never reading
   `~/.claude.json`: aits doesn't borrow another app's credentials, and OpenAI's docs say not to use `backend-api`.

## If Arthur says yes (approved 2026-12-29; this was the plan)

Build order: login + token refresh (tested against the real consent screen once, by Arthur in the browser) → Responses
adapter with recorded-stream tests → model entry + status line → the ladder tasks on one GPT model next to Haiku, to see
where it sits. Consent, approvals and any usage settings stay Arthur's clicks in OpenAI's pages.

## Built (2026-12-29)

- `aits login chatgpt` / `aits logout chatgpt [--forget]` (`src/models/chatgpt-auth.js`). Host id `urn:uuid:<v4>` in
  `~/.config/aits/chatgpt-host-id`, made before the first sign-in and kept across sign-outs. Authorize with
  `client_id=dynamic_agent_client`, `agent_name_hint=aits`, the host id, PKCE S256, fresh state and nonce, callback
  `http://127.0.0.1:1455/auth/callback` (any free port if 1455 is taken; Codex uses 1455 too). Later sign-ins reuse the
  issued `oaiapp_...` id with `login_hint`. `error=access_denied` stops before any exchange. The ID token is verified
  against OpenAI's JWKS (RS256; iss, aud, exp, nonce); plan usage needs `chatgpt.tokens.use.direct` in the granted
  scopes, and without it the sign-in is kept but marked off. The record (`keys/chatgpt.json`, 0600 on Unix, atomic) holds
  client id, identity, tokens, scopes, expiry. Access tokens refresh 5 min before expiry (never before
  `earliest_refresh_at` unless expired) under a lock file, re-reading the file first, so the daemon and an in-process
  TUI never race a rotating refresh token; the rotated token is saved with the new access token. Dead refresh tokens
  (`invalid_grant`, `refresh_token_reused`, ...) clear the tokens and ask for a new sign-in. Logout revokes the refresh
  token (retries with backoff, says so if unconfirmed) and keeps the client and host ids. After sign-in, `GET /v1/models`
  (filtered to `visibility == "list"`) is saved to `chatgpt-models.json` and printed; the first sign-in prints "You're
  using your ChatGPT plan" with the Manage usage link.
- `src/models/responses.js`: `POST https://api.openai.com/v1/responses`, `store:false`, `stream:true`, SSE over
  node:https. System prompt as `instructions`; tools as one `aits` namespace of strict function tools; history as input
  items; reasoning items (with `encrypted_content`) replayed without their ids. Plan error codes from the
  errors-and-recovery page map to a stop (`PlanError`, run ends as "plan") or bounded retries (`..._usage_unavailable`,
  `..._user_unavailable`, 5xx); a 401 forces one token refresh. Request ids are kept in error messages.
- Models: `chatgpt:<id>` for any id, `gpt` = the first one the account listed at sign-in. No model id is hard-coded.
  Reasoning effort (added 2026-12-29, from the first real model list): each `/v1/models` entry carries
  `default_reasoning_level` and `supported_reasoning_levels` ({effort, description}; low ... xhigh, max, and on some
  models `ultra` "with automatic task delegation" and `persistent`); aits sends `reasoning.effort` (the default unless
  `/effort`, `--effort` or config.json say otherwise) next to `summary: "auto"`. A level the route refuses (any error
  naming `reasoning.effort`) is dropped once and the session stops asking for one. Untested: whether `ultra` and
  `persistent`, which look like Codex features, work on this route at all.
  Price 0: outside the ledger and the cap. Context window: the account's model list if it carries `context_window`,
  else Codex's bundled metadata (openai/codex `codex-rs/models-manager/models.json`, read 2026-12-29: 500K for
  gpt-6.2-sol, gpt-6.1-sol, gpt-6.1-terra; 272K for the other listed slugs; its default `context_window`, not the 872K
  `max_context_window`), else Codex's fallback, 272K. Soft limit (where masking starts) = half the window: plan usage
  isn't priced per token, so the soft cap is only about keeping calls fast. The saved model list keeps the raw
  `/v1/models` entries too, to see what this route returns. No Haiku coach by default. TUI: "ChatGPT plan" in place of dollars and a one-time "Using ChatGPT plan · Manage usage" line.
- Unattended runs (`--bg`, MCP `aits_run`, `-p`, the ladder) refuse plan models unless config.json has
  `"chatgptBackground": true`. TUI sessions running inside aitsd are interactive and may use it.
- Tests (all offline): `test/unit/chatgpt-auth.test.mjs` (PKCE, URL, callback, ID token, refresh on a fake clock,
  the lock, whole login/logout against a fake OpenAI), `test/unit/responses.test.mjs` (synthetic SSE streams: text,
  namespaced function calls, reasoning, usage, `response.failed`, admission errors), `test/unit/chatgpt-models.test.mjs`
  and `test/sandbox/plan.test.mjs` (the refusal, through the real Runner gate with a fake model call).

### Where the docs said more than this note (the docs win)

- Tools must be grouped in a **namespace** (or sent as `additional_tools` input items), not plain top-level function
  tools; function calls come back with `namespace`.
- `{role: "system"}` items are rejected: the system prompt goes in `instructions`.
- More fields are unsupported than the note listed: `background`, `conversation`, `max_tool_calls`, `metadata`,
  `moderation`, `multi_agent`, `prompt`, `prompt_cache_retention`, `safety_identifier`, `top_logprobs`, `top_p`,
  `truncation`, `user` (as well as `temperature`, `max_output_tokens`, `previous_response_id`). Also no `tool_search`.
- Sign-out is **revoke** (the OIDC revocation endpoint, `token_type_hint=refresh_token`) then clear the tokens, keeping
  the client id and host id for the next sign-in; not "delete the file" (`--forget` does that).
- The ID token must be validated (signature and claims) and the granted scope checked; a declined plan scope is a
  normal outcome to handle, not an error.
- The token response carries `earliest_refresh_at`; refreshes must be serialised so two processes don't race.
- The host id may be a JWK thumbprint URI (recommended), `urn:uuid:` (supported, used here) or `did:key`.
- Remote VMs are a documented case (copy the credential file, keep the VM's own host id), so unattended use isn't
  forbidden by the docs; keeping it opt-in is aits's own caution.
- Plus: the five-hour usage limit is shared across every app using the plan; Pro has no five-hour limit.

### Untested until the first real sign-in

The consent screen and the exact callback (does it carry `client_id` and `iss`?), whether the authorize endpoint takes
exactly this parameter set, the real SSE event mix on this route, whether input `function_call` items may carry
`namespace`, whether `reasoning: {summary: "auto"}` is accepted (if refused as unsupported, aits drops it once and
retries), the model list's fields (does it carry `context_window`? the raw entries are saved in `chatgpt-models.json`), the format of `earliest_refresh_at`, revocation, and
`explorer.exe` opening a URL with `&` in it (the URL is printed as well). Not done on purpose: `id_token_hint` (the URL
is printed for the person, and the docs ask to keep that hint out of output), several accounts, `force_reconsent`.

### First sign-in

1. `aits login chatgpt`. The browser opens OpenAI's page (or open the printed URL). Name the agent (aits), choose the
   workspace, allow ChatGPT plan usage. The tab should say "Signed in"; the terminal prints the notice and your models.
2. `aits -m gpt` (or `-m chatgpt:<id>` from the list), ask something small, then a task with a tool call or two. Check the
   status line says "ChatGPT plan" and the reply streams back; then look at the app's usage at
   <https://chatgpt.com/settings/usage>.
3. If anything fails, the message names the HTTP status, the error code and the request id.
