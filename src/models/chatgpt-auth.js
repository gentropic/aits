// Sign in with ChatGPT (OpenAI's "ChatGPT plan usage" for open-source, locally hosted apps), as documented at
// https://developers.openai.com/siwc/token-sharing-open-source (read 2026-12-29): OAuth code + PKCE (S256) through
// the system browser, a loopback callback on 127.0.0.1, dynamic client registration (client_id=dynamic_agent_client
// the first time, the issued oaiapp_... id after that), a stable per-host ext_agent_host_id, and rotating refresh
// tokens. One ChatGPT account per machine.
//
//   ~/.config/aits/chatgpt-host-id   the host id (urn:uuid:...), made once before the first sign-in; not a credential
//   ~/.config/aits/keys/chatgpt.json the credential record (0600, written atomically): client id, identity, tokens
//   ~/.config/aits/chatgpt-models.json  the account's model list (visibility "list"), saved at sign-in
//
// Tokens are never printed or logged: errors carry the OAuth error code and description, never a request or response
// body that holds a token. `net` and `clock` are swapped out by the tests.
import http from "node:http";
import https from "node:https";
import { spawn } from "node:child_process";
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync, chmodSync, statSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "../core/ledger.js";

export const ISSUER = "https://auth.openai.com";
export const AUTHORIZE = `${ISSUER}/api/accounts/authorize`;
export const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
export const REVOKE = `${ISSUER}/api/accounts/oauth/revoke`;
export const JWKS = `${ISSUER}/.well-known/jwks.json`;
export const RESOURCE = "https://api.openai.com/v1";
export const MODELS_URL = "https://api.openai.com/v1/models";
export const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const USAGE_URL = "https://chatgpt.com/settings/usage";
export const AGENT_NAME = "aits";
export const CALLBACK_PATH = "/auth/callback";
const PORT = 1455;               // the docs' example port; any free port works (only the port may vary)
const REFRESH_AHEAD_MS = 5 * 60_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;

// ---------------------------------------------------------------- files
const keysDir = () => join(configDir(), "keys");
export const credPath = () => join(keysDir(), "chatgpt.json");
const hostPath = () => join(configDir(), "chatgpt-host-id");
export const modelsPath = () => join(configDir(), "chatgpt-models.json");

function writePrivate(path, value) {   // atomic, owner-only (0600 on Unix; best effort on Windows)
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  try { chmodSync(path, 0o600); } catch { }
}
export function readCreds() { try { return JSON.parse(readFileSync(credPath(), "utf8")); } catch { return null; } }
export const writeCreds = (rec) => writePrivate(credPath(), rec);

/** This machine's ext_agent_host_id: made once (a UUIDv4 as urn:uuid:), kept across sign-ins and sign-outs. */
export function hostId() {
  try { const v = readFileSync(hostPath(), "utf8").trim(); if (v) return v; } catch { }
  const id = `urn:uuid:${randomUUID()}`;
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(hostPath(), id + "\n");
  return id;
}

/** Signed in, with plan usage granted? */
export function signedIn() { const c = readCreds(); return !!(c?.refresh_token && c.client_id && c.plan_enabled); }

// ---------------------------------------------------------------- the network (swapped in tests)
function request(url, { method = "GET", headers = {}, body = null } = {}, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const req = https.request(new URL(url), { method, headers: { Accept: "application/json", ...headers, ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { clearTimeout(timer); const text = Buffer.concat(chunks).toString("utf8"); let json = null; try { json = JSON.parse(text); } catch { } resolve({ status: res.statusCode, json, text }); });
      res.on("error", (e) => { clearTimeout(timer); reject(e); });
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error(`timed out after ${timeoutMs / 1000} s`), { name: "TimeoutError" })), timeoutMs);
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
    req.end(body);
  });
}
export const net = {
  postForm: (url, params) => request(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString() }),
  getJSON: (url, token) => request(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} }),
};
export const clock = { now: () => Date.now() };

// ---------------------------------------------------------------- PKCE, the authorize URL, the callback
const b64url = (buf) => Buffer.from(buf).toString("base64url");
export function pkce() {
  const verifier = b64url(randomBytes(48));   // 64 characters, inside RFC 7636's 43-128
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

/** The authorization request. A saved clientId means reauthorization: no agent_name_hint then. */
export function authorizeURL({ clientId = null, hostId, redirectUri, state, nonce, challenge, loginHint = null }) {
  const p = new URLSearchParams({ client_id: clientId || "dynamic_agent_client" });
  if (!clientId) p.set("agent_name_hint", AGENT_NAME);
  p.set("ext_agent_host_id", hostId);
  if (clientId && loginHint) p.set("login_hint", loginHint);
  // id_token_hint is not sent: the URL is printed for the person, and the docs ask to keep that hint out of output
  for (const [k, v] of Object.entries({ response_type: "code", redirect_uri: redirectUri, scope: SCOPES, resource: RESOURCE,
                                       state, nonce, code_challenge_method: "S256", code_challenge: challenge })) p.set(k, v);
  return `${AUTHORIZE}?${p}`;
}

export class LoginError extends Error { constructor(msg, code) { super(msg); this.name = "LoginError"; this.code = code; } }

/** The callback's query: {code, clientId} for the exchange, or a LoginError. pending: {state, clientId (null = new)}. */
export function parseCallback(params, pending) {
  const q = params instanceof URLSearchParams ? params : new URLSearchParams(params);
  if (q.get("state") !== pending.state) throw new LoginError("the sign-in reply didn't match this attempt (state); try again", "state");
  if (q.get("iss") && q.get("iss") !== ISSUER) throw new LoginError(`the sign-in reply came from an unexpected issuer (${q.get("iss")})`, "iss");
  if (q.get("error") === "access_denied") throw new LoginError("you declined in the browser; nothing was saved. Run `aits login chatgpt` again to allow it.", "access_denied");
  if (q.get("error")) throw new LoginError(`sign-in failed: ${q.get("error")}${q.get("error_description") ? ` (${q.get("error_description")})` : ""}`, q.get("error"));
  const code = q.get("code");
  if (!code) throw new LoginError("the sign-in reply had no code", "no_code");
  const got = q.get("client_id");
  if (pending.clientId) {
    if (got && got !== pending.clientId) throw new LoginError("the sign-in reply named a different app registration than the saved one; nothing was changed", "client_mismatch");
    return { code, clientId: pending.clientId };
  }
  if (!got || got === "dynamic_agent_client") throw new LoginError("registration didn't complete (no client id came back); try again", "no_client_id");
  return { code, clientId: got };
}

// ---------------------------------------------------------------- the ID token
const b64json = (s) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
/** Verify an RS256 ID token against a JWKS ({keys:[...]}) and check iss, aud, exp and nonce. Returns its claims. */
export function validateIdToken(idToken, { jwks, clientId, nonce, now = clock.now() }) {
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw new LoginError("the ID token is malformed", "id_token");
  const head = b64json(parts[0]), claims = b64json(parts[1]);
  if (head.alg !== "RS256") throw new LoginError(`the ID token uses ${head.alg}, not RS256`, "id_token");
  const jwk = (jwks?.keys || []).find((k) => k.kid === head.kid) || (jwks?.keys?.length === 1 && !head.kid ? jwks.keys[0] : null);
  if (!jwk) throw new LoginError("the ID token's signing key isn't in OpenAI's published keys", "id_token");
  const ok = verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(parts[2], "base64url"));
  if (!ok) throw new LoginError("the ID token's signature doesn't verify", "id_token");
  if (claims.iss !== ISSUER) throw new LoginError(`the ID token's issuer is ${claims.iss}`, "id_token");
  if (!(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(clientId)) throw new LoginError("the ID token was issued to a different client", "id_token");
  if (!(claims.exp * 1000 > now - 60_000)) throw new LoginError("the ID token has expired", "id_token");
  if (claims.nonce !== nonce) throw new LoginError("the ID token's nonce doesn't match this attempt", "id_token");
  if (!claims.sub) throw new LoginError("the ID token has no subject", "id_token");
  return claims;
}

// ---------------------------------------------------------------- token responses
const oauthError = (res) => res.json?.error ? `${res.json.error}${res.json.error_description ? `: ${res.json.error_description}` : ""}`
  : res.json?.detail ? String(res.json.detail) : `HTTP ${res.status}`;
const toMs = (v) => v == null ? null : typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : Date.parse(v) || null;

/** Fold a token response into the record: access, expiry, scopes and the rotated refresh token together. */
export function applyTokens(rec, tok, now = clock.now()) {
  const out = { ...rec, access_token: tok.access_token, token_type: tok.token_type || "Bearer", expires_in: tok.expires_in,
                expires_at: now + (Number(tok.expires_in) || 3600) * 1000, saved_at: new Date(now).toISOString() };
  if (tok.refresh_token) out.refresh_token = tok.refresh_token;
  if (tok.id_token) out.id_token = tok.id_token;
  if (tok.scope) out.scopes = String(tok.scope).split(/\s+/).filter(Boolean).sort();
  out.earliest_refresh_at = toMs(tok.earliest_refresh_at);
  out.plan_enabled = (out.scopes || []).includes(PLAN_SCOPE);
  return out;
}

// refresh errors that mean the token set is gone for good (the docs' list): clear tokens, sign in again
const DEAD = new Set(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"]);
export class AuthError extends Error { constructor(msg, { stop = false } = {}) { super(msg); this.name = "AuthError"; if (stop) this.stop = "plan"; } }

/** Is this record's access token due for a refresh? (near expiry; never before earliest_refresh_at unless expired) */
export function needsRefresh(rec, now = clock.now()) {
  if (!rec?.access_token || !rec.expires_at) return true;
  if (now >= rec.expires_at) return true;
  if (rec.earliest_refresh_at && now < rec.earliest_refresh_at) return false;
  return rec.expires_at - now < REFRESH_AHEAD_MS;
}

// one refresh at a time across processes (the daemon and an in-process TUI share the file): a lock file, and a re-read
// after taking it, since the other process may have rotated the token already
async function withLock(fn) {
  const lock = `${credPath()}.lock`;
  for (const t0 = Date.now(); ;) {
    try { writeFileSync(lock, String(process.pid), { flag: "wx" }); break; }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 60_000) { rmSync(lock, { force: true }); continue; } } catch { continue; }
      if (Date.now() - t0 > 30_000) throw new AuthError("another aits process holds the ChatGPT token lock (keys/chatgpt.json.lock); try again");
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  try { return await fn(); } finally { rmSync(lock, { force: true }); }
}

let memo = null;   // {access_token, expires_at, ...} of the last record this process used
/** A valid access token for the Responses API, refreshed (and the rotated refresh token saved) when near expiry. */
export async function accessToken({ force = false } = {}) {
  if (!force && memo && !needsRefresh(memo)) return memo.access_token;
  let rec = readCreds();
  if (!rec?.refresh_token || !rec.client_id) throw new AuthError("not signed in to ChatGPT: run `aits login chatgpt`", { stop: true });
  if (!rec.plan_enabled) throw new AuthError("ChatGPT plan usage isn't enabled for aits (it wasn't granted at sign-in): run `aits login chatgpt` and allow it", { stop: true });
  if (!force && !needsRefresh(rec)) { memo = rec; return rec.access_token; }
  const stale = rec.access_token;
  rec = await withLock(async () => {
    const cur = readCreds();
    if (!cur?.refresh_token) throw new AuthError("signed out of ChatGPT meanwhile: run `aits login chatgpt`", { stop: true });
    if (cur.access_token !== stale && !needsRefresh(cur)) return cur;   // another process refreshed it
    const res = await net.postForm(TOKEN, { grant_type: "refresh_token", client_id: cur.client_id, refresh_token: cur.refresh_token, resource: RESOURCE });
    if (res.status === 200 && res.json?.access_token) { const next = applyTokens(cur, res.json); writeCreds(next); return next; }
    const code = res.json?.error;
    if (DEAD.has(code)) {
      const { access_token, refresh_token, id_token, ...keep } = cur;
      writeCreds({ ...keep, signed_out: new Date(clock.now()).toISOString() });
      throw new AuthError(`the ChatGPT session ended (${code}): run \`aits login chatgpt\` to sign in again`, { stop: true });
    }
    if (code === "invalid_client") throw new AuthError("OpenAI doesn't accept aits's saved client id (invalid_client): run `aits logout chatgpt --forget`, then `aits login chatgpt`", { stop: true });
    throw Object.assign(new AuthError(`couldn't refresh the ChatGPT token (${oauthError(res)})`), { retry: res.status >= 500 || res.status === 429 });
  });
  memo = rec;
  return rec.access_token;
}
export const forgetMemo = () => { memo = null; };

// ---------------------------------------------------------------- login / logout
/** Open the system browser at url. Returns false if nothing could be started. */
export function openBrowser(url) {
  const [cmd, args] = process.platform === "win32" ? ["explorer.exe", [url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try { const p = spawn(cmd, args, { stdio: "ignore", detached: true }); p.on("error", () => {}); p.unref(); return true; } catch { return false; }
}

/** The loopback listener: on 127.0.0.1 (never localhost), port 1455 or, if that's taken, any free one. */
export function listen(port = PORT) {
  return new Promise((resolve, reject) => {
    let done;
    const got = new Promise((r) => { done = r; });
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname !== CALLBACK_PATH) { res.writeHead(404).end(); return; }
      const ok = !u.searchParams.get("error") && u.searchParams.get("code");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`<!doctype html><meta charset="utf-8"><title>aits</title>` +
        `<p style="font:16px system-ui;margin:3em">${ok ? "Signed in. You can close this tab and go back to aits." : "Sign-in didn't complete. You can close this tab; aits says why."}</p>`);
      done(u.searchParams);
    });
    server.once("error", (e) => { if (e.code === "EADDRINUSE" && port) resolve(listen(0)); else reject(e); });
    server.listen(port, "127.0.0.1", () => resolve({ redirectUri: `http://127.0.0.1:${server.address().port}${CALLBACK_PATH}`, callback: got, close: () => { server.close(); server.closeAllConnections?.(); } }));
  });
}

/** The models this account may use: [{slug, display_name, context_window?}] in the server's order. The whole
 *  response's entries are saved too (raw), to see what fields this route really returns. */
export async function fetchModels(token) {
  const res = await net.getJSON(MODELS_URL, token);
  if (res.status !== 200) throw new Error(`listing models failed: ${oauthError(res)}`);
  const raw = res.json?.models || [];
  const list = raw.filter((m) => m.visibility === "list")
    .map((m) => ({ slug: m.slug, display_name: m.display_name || m.slug, ...(m.context_window ? { context_window: m.context_window } : {}) }));
  writeFileSync(modelsPath(), JSON.stringify({ fetched_at: new Date(clock.now()).toISOString(), models: list, raw }, null, 2) + "\n");
  return list;
}
// what aits reads from each model's raw entry (the rest stays in the file for reference)
const KEEP = ["context_window", "max_context_window", "default_reasoning_level", "supported_reasoning_levels", "input_modalities"];
/** The saved list, each entry with the fields aits uses from its raw /v1/models entry (lists saved before raw lack them). */
export function cachedModels() {
  try {
    const f = JSON.parse(readFileSync(modelsPath(), "utf8"));
    const raw = new Map((f.raw || []).map((m) => [m.slug, m]));
    return (f.models || []).map((m) => ({ ...Object.fromEntries(KEEP.filter((k) => raw.get(m.slug)?.[k] != null).map((k) => [k, raw.get(m.slug)[k]])), ...m }));
  } catch { return []; }
}

/** `aits login chatgpt`. say(text) prints for the person. Returns 0 on success. */
export async function login({ say = console.log, open = openBrowser } = {}) {
  const prev = readCreds();
  const host = hostId();   // chosen and persisted before the first sign-in
  const clientId = prev?.client_id || null;
  const { verifier, challenge } = pkce();
  const state = b64url(randomBytes(24)), nonce = b64url(randomBytes(24));
  const srv = await listen();
  try {
    const url = authorizeURL({ clientId, hostId: host, redirectUri: srv.redirectUri, state, nonce, challenge, loginHint: prev?.email });
    say(`${clientId ? "Signing in to ChatGPT again" : "Continue with ChatGPT"}: your browser should open OpenAI's sign-in page${clientId ? "" : ", where you name and allow aits"}.`);
    if (!open(url)) say("Couldn't open a browser.");
    say(`If it didn't open, go to:\n${url}\n(waiting up to 5 minutes for the browser; Ctrl-C to give up)`);
    let timer;
    const params = await Promise.race([srv.callback, new Promise((_, rej) => { timer = setTimeout(() => rej(new LoginError("no answer from the browser in 5 minutes", "timeout")), LOGIN_TIMEOUT_MS); })]);
    clearTimeout(timer);
    const cb = parseCallback(params, { state, clientId });
    const res = await net.postForm(TOKEN, { grant_type: "authorization_code", client_id: cb.clientId, code: cb.code, code_verifier: verifier, redirect_uri: srv.redirectUri, resource: RESOURCE });
    if (res.status !== 200 || !res.json?.access_token) {
      if (!clientId && cb.clientId) writeCreds({ client_id: cb.clientId, ext_agent_host_id: host, issuer: ISSUER });   // keep the registration
      throw new LoginError(`exchanging the code failed (${oauthError(res)}); run \`aits login chatgpt\` again`, res.json?.error || "exchange");
    }
    const jw = await net.getJSON(JWKS);
    const claims = validateIdToken(res.json.id_token, { jwks: jw.json, clientId: cb.clientId, nonce });
    if (prev?.subject && prev.client_id === cb.clientId && prev.subject !== claims.sub)
      throw new LoginError("that's a different ChatGPT account than the one aits is registered with; nothing was changed (aits logout chatgpt --forget to switch)", "account_mismatch");
    let rec = applyTokens({ ...(prev?.client_id === cb.clientId ? prev : {}), email: claims.email || prev?.email || null, issuer: ISSUER, subject: claims.sub,
                            client_id: cb.clientId, ext_agent_host_id: host }, res.json);
    delete rec.signed_out;
    if (!rec.plan_enabled) {
      writeCreds(rec);
      say(`Signed in${rec.email ? ` as ${rec.email}` : ""}, but ChatGPT plan usage wasn't granted, so aits can't use it. To allow it, run \`aits login chatgpt\` again and approve plan usage; or use an API key model instead.`);
      return 1;
    }
    const first = !rec.welcomed;
    rec.welcomed = true;
    writeCreds(rec);
    memo = null;
    say(`Signed in to ChatGPT${rec.email ? ` as ${rec.email}` : ""}.`);
    if (first) say(`\nYou're using your ChatGPT plan\nEligible usage in aits uses your ChatGPT plan. Manage usage in your ChatGPT settings: ${USAGE_URL}\n`);
    try {
      const list = await fetchModels(rec.access_token);
      if (list.length) say(`Models for this account (aits -m chatgpt:<id>; -m gpt = the first):\n${list.map((m) => `  chatgpt:${m.slug}  ${m.display_name}`).join("\n")}`);
      else say("This account lists no models for apps; check your plan in ChatGPT settings.");
    } catch (e) { say(`(couldn't list the models: ${e.message}; aits -m chatgpt:<id> still works)`); }
    return 0;
  } finally { srv.close(); }
}

/** `aits logout chatgpt`: revoke the refresh token, then clear the tokens. Keeps the client id and the host id for the
 *  next sign-in, as the docs ask; forget=true drops the registration too (the host id stays). */
export async function logout({ say = console.log, forget = false, tries = 3 } = {}) {
  const rec = readCreds();
  if (!rec) { say("Not signed in to ChatGPT."); return 0; }
  let confirmed = !rec.refresh_token;
  for (let i = 0; !confirmed && i < tries; i++) {
    try {
      const res = await net.postForm(REVOKE, { token: rec.refresh_token, token_type_hint: "refresh_token", client_id: rec.client_id });
      if (res.status === 200) confirmed = true;
      else if (res.status < 500) break;
    } catch { }
    if (!confirmed && i < tries - 1) await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
  }
  if (forget) rmSync(credPath(), { force: true });
  else { const { access_token, refresh_token, id_token, expires_at, earliest_refresh_at, ...keep } = rec; writeCreds({ ...keep, signed_out: new Date(clock.now()).toISOString() }); }
  memo = null;
  say(confirmed ? "Signed out of ChatGPT." : `Signed out here, but OpenAI didn't confirm the session was revoked. You can disconnect aits in ChatGPT settings: ${USAGE_URL}`);
  return 0;
}
