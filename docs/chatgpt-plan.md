# Using a ChatGPT plan in aits: design note

Status: **proposal, nothing built.** Written 2026-12-29 from OpenAI's docs as read that day. Arthur decides.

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

## If Arthur says yes

Build order: login + token refresh (tested against the real consent screen once, by Arthur in the browser) → Responses
adapter with recorded-stream tests → model entry + status line → the ladder tasks on one GPT model next to Haiku, to see
where it sits. Consent, approvals and any usage settings stay Arthur's clicks in OpenAI's pages.
