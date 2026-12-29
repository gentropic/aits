// Sign in with ChatGPT (src/models/chatgpt-auth.js), offline: PKCE and the authorize URL, the callback rules, ID-token
// validation against a JWKS, the refresh logic on a fake clock, and whole login/logout runs against a fake OpenAI
// (net swapped out; the browser is a function that answers the loopback callback). Nothing here talks to OpenAI.
import "../helpers.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { statSync, rmSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import * as A from "../../src/models/chatgpt-auth.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function idToken(claims, { kid = "k1", key = privateKey } = {}) {
  const head = b64({ alg: "RS256", typ: "JWT", kid }), body = b64(claims);
  return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key).toString("base64url")}`;
}
const NOW = 1_800_000_000_000;
const claims = (o = {}) => ({ iss: A.ISSUER, aud: "oaiapp_test", sub: "user-1", email: "a@example.com", exp: NOW / 1000 + 3600, iat: NOW / 1000, nonce: "n1", ...o });

const realNet = { ...A.net };
let posts = [];
beforeEach(() => {
  rmSync(A.credPath(), { force: true }); A.forgetMemo(); posts = [];
  Object.assign(A.net, realNet); A.clock.now = () => NOW;
});

test("PKCE: S256 of the verifier, base64url without padding", () => {
  const { verifier, challenge } = A.pkce();
  assert.ok(verifier.length >= 43 && verifier.length <= 128);
  assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"));
  assert.ok(!/[=+/]/.test(challenge + verifier));
});

test("authorize URL: first registration vs reauthorization", () => {
  const base = { hostId: "urn:uuid:h", redirectUri: "http://127.0.0.1:1455/auth/callback", state: "s", nonce: "n", challenge: "c" };
  const u = new URL(A.authorizeURL(base));
  assert.equal(u.origin + u.pathname, "https://auth.openai.com/api/accounts/authorize");
  const q = u.searchParams;
  assert.equal(q.get("client_id"), "dynamic_agent_client");
  assert.equal(q.get("agent_name_hint"), "aits");
  assert.equal(q.get("ext_agent_host_id"), "urn:uuid:h");
  assert.equal(q.get("response_type"), "code");
  assert.equal(q.get("redirect_uri"), "http://127.0.0.1:1455/auth/callback");
  assert.equal(q.get("scope"), "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct");
  assert.equal(q.get("resource"), "https://api.openai.com/v1");
  assert.equal(q.get("code_challenge_method"), "S256");
  assert.equal(q.get("code_challenge"), "c");
  assert.equal(q.get("state"), "s"); assert.equal(q.get("nonce"), "n");
  assert.equal(q.get("id_token_hint"), null);
  const r = new URL(A.authorizeURL({ ...base, clientId: "oaiapp_x", loginHint: "a@example.com" })).searchParams;
  assert.equal(r.get("client_id"), "oaiapp_x");
  assert.equal(r.get("agent_name_hint"), null, "no agent_name_hint on reauthorization");
  assert.equal(r.get("login_hint"), "a@example.com");
  assert.equal(r.get("ext_agent_host_id"), "urn:uuid:h");
});

test("the host id is made once and kept", () => {
  const a = A.hostId(), b = A.hostId();
  assert.match(a, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(a, b);
});

test("callback: state, access_denied, the issued client id", () => {
  const pend = { state: "s", clientId: null };
  assert.throws(() => A.parseCallback("state=x&code=c&client_id=oaiapp_1", pend), { code: "state" });
  assert.throws(() => A.parseCallback("state=s&error=access_denied", pend), { code: "access_denied" });
  assert.throws(() => A.parseCallback("state=s&code=c", pend), { code: "no_client_id" });
  assert.throws(() => A.parseCallback("state=s&code=c&client_id=dynamic_agent_client", pend), { code: "no_client_id" });
  assert.throws(() => A.parseCallback("state=s&code=c&client_id=oaiapp_1&iss=https://evil.example", pend), { code: "iss" });
  assert.deepEqual(A.parseCallback("state=s&code=c&client_id=oaiapp_1&iss=https://auth.openai.com", pend), { code: "c", clientId: "oaiapp_1" });
  const re = { state: "s", clientId: "oaiapp_1" };
  assert.deepEqual(A.parseCallback("state=s&code=c", re), { code: "c", clientId: "oaiapp_1" }, "reauth may omit client_id");
  assert.throws(() => A.parseCallback("state=s&code=c&client_id=oaiapp_2", re), { code: "client_mismatch" });
});

test("ID token: signature, issuer, audience, expiry, nonce", () => {
  const jwks = { keys: [JWK] }, o = { jwks, clientId: "oaiapp_test", nonce: "n1", now: NOW };
  assert.equal(A.validateIdToken(idToken(claims()), o).sub, "user-1");
  assert.equal(A.validateIdToken(idToken(claims({ aud: ["x", "oaiapp_test"] })), o).sub, "user-1");
  assert.throws(() => A.validateIdToken(idToken(claims({ nonce: "other" })), o), /nonce/);
  assert.throws(() => A.validateIdToken(idToken(claims({ aud: "oaiapp_other" })), o), /different client/);
  assert.throws(() => A.validateIdToken(idToken(claims({ iss: "https://evil.example" })), o), /issuer/);
  assert.throws(() => A.validateIdToken(idToken(claims({ exp: NOW / 1000 - 3600 })), o), /expired/);
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  assert.throws(() => A.validateIdToken(idToken(claims(), { key: other }), o), /signature/);
  assert.throws(() => A.validateIdToken(idToken(claims(), { kid: "k9" }), o), /signing key/);
});

// ---------------------------------------------------------------- refresh
const saved = (o = {}) => A.writeCreds({ client_id: "oaiapp_test", ext_agent_host_id: "urn:uuid:h", subject: "user-1", access_token: "AT0", refresh_token: "RT0",
                                        expires_at: NOW + 3600_000, scopes: ["chatgpt.tokens.use.direct"], plan_enabled: true, ...o });
const fakeRefresh = (n = 1) => async (url, form) => {
  posts.push({ url, form });
  return { status: 200, json: { access_token: `AT${n}`, refresh_token: `RT${n++}`, token_type: "Bearer", expires_in: 3600, scope: "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke" } };
};

test("refresh: only near expiry, with the issued client id, saving the rotated refresh token", async () => {
  saved();
  A.net.postForm = fakeRefresh();
  assert.equal(await A.accessToken(), "AT0", "an hour left: no refresh");
  assert.equal(posts.length, 0);
  A.clock.now = () => NOW + 3600_000 - 60_000;   // a minute left
  assert.equal(await A.accessToken(), "AT1");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "https://auth.openai.com/api/accounts/oauth/token");
  assert.deepEqual(posts[0].form, { grant_type: "refresh_token", client_id: "oaiapp_test", refresh_token: "RT0", resource: "https://api.openai.com/v1" });
  const rec = A.readCreds();
  assert.equal(rec.refresh_token, "RT1"); assert.equal(rec.access_token, "AT1");
  assert.equal(rec.expires_at, NOW + 3600_000 - 60_000 + 3600_000);
  assert.equal(await A.accessToken(), "AT1", "fresh again: from memory");
  assert.equal(posts.length, 1);
  if (process.platform !== "win32") assert.equal(statSync(A.credPath()).mode & 0o777, 0o600);
  assert.ok(!existsSync(A.credPath() + ".lock"), "the lock is released");
});

test("refresh: earliest_refresh_at holds it back until expiry", async () => {
  saved({ expires_at: NOW + 60_000, earliest_refresh_at: NOW + 120_000 });
  A.net.postForm = fakeRefresh();
  assert.equal(await A.accessToken(), "AT0");
  A.clock.now = () => NOW + 61_000; A.forgetMemo();
  assert.equal(await A.accessToken(), "AT1", "expired: refresh whatever earliest_refresh_at says");
});

test("refresh: another process already rotated it (waits for its lock, re-reads, doesn't refresh again)", async () => {
  saved({ expires_at: NOW + 1000 });
  A.net.postForm = async (url, form) => { posts.push(form); return { status: 400, json: { error: "should not be called" } }; };
  writeFileSync(A.credPath() + ".lock", "12345");   // the other process is mid-refresh
  const p = A.accessToken();
  await new Promise((r) => setTimeout(r, 300));
  A.writeCreds({ ...A.readCreds(), access_token: "AT-other", refresh_token: "RT-other", expires_at: NOW + 3600_000 });
  rmSync(A.credPath() + ".lock");
  assert.equal(await p, "AT-other");
  assert.equal(posts.length, 0);
});

test("refresh: a dead refresh token clears the tokens, keeps the registration, and stops", async () => {
  saved({ expires_at: NOW - 1 });
  A.net.postForm = async () => ({ status: 400, json: { error: "refresh_token_reused" } });
  await assert.rejects(A.accessToken(), (e) => e.stop === "plan" && /aits login chatgpt/.test(e.message) && !/RT0/.test(e.message));
  const rec = A.readCreds();
  assert.equal(rec.refresh_token, undefined); assert.equal(rec.access_token, undefined);
  assert.equal(rec.client_id, "oaiapp_test"); assert.equal(rec.ext_agent_host_id, "urn:uuid:h");
});

test("refresh: a 5xx keeps the credentials and is retryable", async () => {
  saved({ expires_at: NOW - 1 });
  A.net.postForm = async () => ({ status: 503, json: { detail: "busy" } });
  await assert.rejects(A.accessToken(), (e) => e.retry === true && !e.stop);
  assert.equal(A.readCreds().refresh_token, "RT0");
});

test("not signed in, or plan usage not granted: a clear stop", async () => {
  await assert.rejects(A.accessToken(), (e) => e.stop === "plan" && /aits login chatgpt/.test(e.message));
  saved({ plan_enabled: false });
  await assert.rejects(A.accessToken(), (e) => e.stop === "plan" && /isn't enabled/.test(e.message));
});

// ---------------------------------------------------------------- whole runs against a fake OpenAI
function fakeOpenAI({ scope = "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke", sub = "user-1" } = {}) {
  let nonce = null;
  A.net.postForm = async (url, form) => {
    posts.push({ url, form });
    if (url === A.TOKEN && form.grant_type === "authorization_code")
      return { status: 200, json: { access_token: "AT-login", refresh_token: "RT-login", id_token: idToken(claims({ nonce, sub })), token_type: "Bearer", expires_in: 3600, scope } };
    if (url === A.REVOKE) return { status: 200, json: null, text: "" };
    return { status: 400, json: { error: "unexpected" } };
  };
  A.net.getJSON = async (url, token) => {
    if (url === A.JWKS) return { status: 200, json: { keys: [JWK] } };
    if (url === A.MODELS_URL) { assert.equal(token, "AT-login"); return { status: 200, json: { models: [{ slug: "gpt-x", display_name: "GPT X", visibility: "list" }, { slug: "hidden", visibility: "hide" }] } }; }
    return { status: 404, json: null };
  };
  // the "browser": reads the authorize URL, answers the loopback callback like OpenAI would
  return (reply) => (url) => {
    const q = new URL(url).searchParams;
    nonce = q.get("nonce");
    const cb = new URL(q.get("redirect_uri"));
    for (const [k, v] of Object.entries(reply(q))) cb.searchParams.set(k, v);
    http.get(cb, (res) => res.resume());
    return true;
  };
}

test("login: registers, validates, saves 0600, shows the plan notice once, lists models", async () => {
  const browser = fakeOpenAI();
  const said = [];
  let seen;
  const code = await A.login({ say: (t) => said.push(t), open: browser((q) => { seen = q; return { code: "C1", state: q.get("state"), client_id: "oaiapp_test", scope: q.get("scope") }; }) });
  assert.equal(code, 0);
  assert.equal(seen.get("client_id"), "dynamic_agent_client");
  assert.match(seen.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  const ex = posts.find((p) => p.form.grant_type === "authorization_code").form;
  assert.equal(ex.client_id, "oaiapp_test"); assert.equal(ex.code, "C1"); assert.equal(ex.redirect_uri, seen.get("redirect_uri"));
  assert.equal(ex.resource, "https://api.openai.com/v1");
  assert.equal(createHash("sha256").update(ex.code_verifier).digest("base64url"), seen.get("code_challenge"));
  const rec = A.readCreds();
  assert.equal(rec.client_id, "oaiapp_test"); assert.equal(rec.subject, "user-1"); assert.equal(rec.refresh_token, "RT-login");
  assert.equal(rec.plan_enabled, true); assert.equal(rec.ext_agent_host_id, A.hostId()); assert.ok(rec.id_token);
  if (process.platform !== "win32") assert.equal(statSync(A.credPath()).mode & 0o777, 0o600);
  const all = said.join("\n");
  assert.match(all, /You're using your ChatGPT plan/);
  assert.match(all, /https:\/\/chatgpt\.com\/settings\/usage/);
  assert.match(all, /chatgpt:gpt-x/); assert.ok(!/hidden/.test(all));
  assert.ok(!all.includes("AT-login") && !all.includes("RT-login"), "no token in the output");
  assert.deepEqual(A.cachedModels().map((m) => m.slug), ["gpt-x"]);
  const file = JSON.parse(readFileSync(A.modelsPath(), "utf8"));
  assert.deepEqual(file.raw.map((m) => m.slug), ["gpt-x", "hidden"], "the raw entries are kept");

  // signing in again: the saved client id, no agent_name_hint, no second notice
  posts = []; said.length = 0;
  assert.equal(await A.login({ say: (t) => said.push(t), open: browser((q) => { seen = q; return { code: "C2", state: q.get("state") }; }) }), 0);
  assert.equal(seen.get("client_id"), "oaiapp_test"); assert.equal(seen.get("agent_name_hint"), null);
  assert.equal(seen.get("login_hint"), "a@example.com");
  assert.ok(!said.join("\n").includes("You're using your ChatGPT plan"));
});

test("login: declined consent stops before any code exchange", async () => {
  const browser = fakeOpenAI();
  await assert.rejects(A.login({ say: () => {}, open: browser((q) => ({ error: "access_denied", state: q.get("state") })) }), { code: "access_denied" });
  assert.equal(posts.length, 0, "no token request");
  assert.equal(A.readCreds(), null);
});

test("login: without the plan scope it signs in but marks plan usage off", async () => {
  const browser = fakeOpenAI({ scope: "email openid profile offline_access" });
  const said = [];
  assert.equal(await A.login({ say: (t) => said.push(t), open: browser((q) => ({ code: "C", state: q.get("state"), client_id: "oaiapp_test" })) }), 1);
  assert.equal(A.readCreds().plan_enabled, false);
  assert.match(said.join("\n"), /wasn't granted/);
  assert.equal(A.signedIn(), false);
});

test("logout: revokes the refresh token, clears tokens, keeps client and host ids", async () => {
  saved();
  fakeOpenAI();
  const said = [];
  await A.logout({ say: (t) => said.push(t) });
  const rv = posts.find((p) => p.url === A.REVOKE).form;
  assert.deepEqual(rv, { token: "RT0", token_type_hint: "refresh_token", client_id: "oaiapp_test" });
  const rec = A.readCreds();
  assert.equal(rec.refresh_token, undefined); assert.equal(rec.access_token, undefined); assert.equal(rec.id_token, undefined);
  assert.equal(rec.client_id, "oaiapp_test");
  assert.match(said[0], /Signed out/);
  await A.logout({ say: () => {}, forget: true });
  assert.equal(A.readCreds(), null);
});

test("logout: unconfirmed revocation still clears locally and says so", async () => {
  saved();
  A.net.postForm = async () => { throw Object.assign(new Error("down"), { code: "ECONNRESET" }); };
  const said = [];
  await A.logout({ say: (t) => said.push(t), tries: 1 });
  assert.equal(A.readCreds().refresh_token, undefined);
  assert.match(said[0], /didn't confirm/);
});
