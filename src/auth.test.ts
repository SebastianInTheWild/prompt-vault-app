import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TokenStore, loadSessionSecret } from "./auth.js";
import { makeApp } from "./testkit.js";

const TENANT = "11111111-2222-3333-4444-555555555555";
const CLIENT = "cccccccc-0000-0000-0000-000000000001";
const SECRET = "x".repeat(40);
const XRW = { "X-Requested-With": "prompt-vault" };

/** Minimaler Test-Identitätsanbieter: JWKS + Token-Endpunkt. */
async function mockIdp() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { nonce: string; claims: Record<string, unknown>; verifier?: string }>();
  let base = "";
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    if (url.pathname === `/${TENANT}/discovery/v2.0/keys`) {
      res.setHeader("Content-Type", "application/json").end(JSON.stringify({ keys: [jwk] }));
    } else if (url.pathname === `/${TENANT}/oauth2/v2.0/token` && req.method === "POST") {
      let body = "";
      for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      const entry = codes.get(f.get("code") ?? "");
      if (!entry || f.get("client_secret") !== SECRET || f.get("client_id") !== CLIENT || !f.get("code_verifier")) {
        res.statusCode = 400;
        return void res.end(JSON.stringify({ error: "invalid_grant" }));
      }
      codes.delete(f.get("code")!);
      const idToken = await new SignJWT({ nonce: entry.nonce, tid: TENANT, ...entry.claims })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(`${base}/${TENANT}/v2.0`)
        .setAudience(CLIENT)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      res.setHeader("Content-Type", "application/json").end(JSON.stringify({ id_token: idToken }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, codes, close: () => server.close() };
}

async function setup(allowed = "sebastian@example.com", requiredRole?: string, extraEnv: Record<string, string> = {}) {
  const idp = await mockIdp();
  const kit = await makeApp({
    env: (b) => ({
      ENTRA_TENANT_ID: TENANT, ENTRA_CLIENT_ID: CLIENT, ENTRA_CLIENT_SECRET: SECRET, PUBLIC_URL: b,
      ALLOWED_USERS: allowed, REQUIRED_ROLE: requiredRole ?? "none", ...extraEnv,
    }),
    entraAuthority: `${idp.base}/${TENANT}`,
  });
  const { base, tokens, dir } = kit;

  /** Führt den kompletten Login durch und liefert das Session-Cookie bzw. die Fehlerantwort. */
  async function login(claims: Record<string, unknown>, tamper?: (cb: URL) => void) {
    const r1 = await fetch(`${base}/auth/login`, { redirect: "manual" });
    assert.equal(r1.status, 302);
    const loc = new URL(r1.headers.get("location")!);
    assert.equal(loc.pathname, `/${TENANT}/oauth2/v2.0/authorize`);
    assert.equal(loc.searchParams.get("client_id"), CLIENT);
    assert.equal(loc.searchParams.get("code_challenge_method"), "S256");
    assert.equal(loc.searchParams.get("redirect_uri"), `${base}/auth/callback`);
    const oidcCookie = r1.headers.get("set-cookie")!.split(";")[0];
    const code = `code-${Math.random()}`;
    idp.codes.set(code, { nonce: loc.searchParams.get("nonce")!, claims });
    const cb = new URL(`${base}/auth/callback`);
    cb.searchParams.set("code", code);
    cb.searchParams.set("state", loc.searchParams.get("state")!);
    tamper?.(cb);
    const r2 = await fetch(cb, { redirect: "manual", headers: { Cookie: oidcCookie } });
    const sc = r2.headers.getSetCookie().find((c) => c.startsWith("pv_session=") && !c.includes("Max-Age=0"));
    return { res: r2, session: sc?.split(";")[0], setCookie: sc };
  }

  return {
    base, idp, tokens, dir, login, kit,
    close: async () => { idp.close(); await kit.close(); },
  };
}

const me = { preferred_username: "Sebastian@Example.com", name: "Sebastian", oid: "oid-1" };

test("Entra-Login: Erfolg, Session-Cookie, /api/me", async () => {
  const s = await setup();
  try {
    assert.deepEqual(await fetch(`${s.base}/auth/config`).then((r) => r.json()), { entra: true, setup: false });
    assert.equal((await fetch(`${s.base}/api/me`)).status, 401);
    const { res, session, setCookie } = await s.login(me);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/");
    assert.ok(session);
    assert.match(setCookie!, /HttpOnly/);
    assert.match(setCookie!, /SameSite=Lax/);
    const body = await fetch(`${s.base}/api/me`, { headers: { Cookie: session! } }).then((r) => r.json());
    // Noch kein Administrator festgelegt: der erste berechtigte Benutzer wird Administrator
    assert.deepEqual(body, { via: "session", user: { name: "Sebastian", email: "sebastian@example.com", admin: true }, admin: true, repoReady: true });
    // Manipuliertes Cookie wird abgelehnt
    assert.equal((await fetch(`${s.base}/api/me`, { headers: { Cookie: session! + "x" } })).status, 401);
  } finally { await s.close(); }
});

test("Entra-Login: nicht freigegebener Benutzer, falscher state, falsche nonce, falscher Mandant", async () => {
  const s = await setup();
  try {
    const other = await s.login({ preferred_username: "fremd@example.com", name: "Fremd", oid: "oid-2" });
    assert.equal(other.res.status, 403);
    assert.equal(other.session, undefined);

    const badState = await s.login(me, (u) => u.searchParams.set("state", "falsch"));
    assert.equal(badState.res.status, 400);
    assert.equal(badState.session, undefined);

    const noCookie = await fetch(`${s.base}/auth/callback?code=x&state=y`, { redirect: "manual" });
    assert.equal(noCookie.status, 400);

    const badNonce = await s.login({ ...me, nonce: "falsch" });
    assert.equal(badNonce.res.status, 401);
    assert.equal(badNonce.session, undefined);

    const wrongTenant = await s.login({ ...me, tid: "00000000-0000-0000-0000-000000000000" });
    assert.equal(wrongTenant.res.status, 403);

    // Freigabe auch per Objekt-ID möglich
    const s2 = await setup("oid-9");
    try {
      const ok = await s2.login({ preferred_username: "egal@example.com", name: "X", oid: "oid-9" });
      assert.equal(ok.res.status, 302);
    } finally { await s2.close(); }
  } finally { await s.close(); }
});

test("Zugriff über App-Rolle aus Entra (ohne Benutzerliste)", async () => {
  const s = await setup("", "PromptVault.User");
  try {
    const ok = await s.login({ ...me, roles: ["PromptVault.User", "Andere"] });
    assert.equal(ok.res.status, 302);
    assert.ok(ok.session);
    assert.equal((await fetch(`${s.base}/api/me`, { headers: { Cookie: ok.session! } })).status, 200);

    // ein anderes Konto (kein Administrator): ohne Rolle -> abgelehnt
    const other = { preferred_username: "andere@example.com", name: "Andere", oid: "oid-77" };
    const noRole = await s.login({ ...other });
    assert.equal(noRole.res.status, 403);
    assert.equal(noRole.session, undefined);
    // andere Rolle -> abgelehnt
    const wrong = await s.login({ ...other, roles: ["Anderes.Recht"] });
    assert.equal(wrong.res.status, 403);
    // roles ist kein Array -> abgelehnt
    const bad = await s.login({ ...other, roles: "PromptVault.User" });
    assert.equal(bad.res.status, 403);
  } finally { await s.close(); }
});

test("Rolle und Benutzerliste ergänzen sich", async () => {
  const s = await setup("liste@example.com", "PromptVault.User");
  try {
    assert.equal((await s.login({ preferred_username: "liste@example.com", name: "L", oid: "o1" })).res.status, 302);
    assert.equal((await s.login({ preferred_username: "rolle@example.com", name: "R", oid: "o2", roles: ["PromptVault.User"] })).res.status, 302);
    assert.equal((await s.login({ preferred_username: "keins@example.com", name: "K", oid: "o3" })).res.status, 403);
  } finally { await s.close(); }
});

test("Tokens: erstellen, nutzen (REST + MCP), widerrufen, ablaufen, nur Hash gespeichert", async () => {
  const s = await setup();
  try {
    const { session } = await s.login(me);
    const cookie = { Cookie: session! };
    const J = { "Content-Type": "application/json" };

    // CSRF: Schreibzugriff mit Cookie ohne Header wird abgelehnt
    assert.equal((await fetch(`${s.base}/api/tokens`, { method: "POST", headers: { ...cookie, ...J }, body: JSON.stringify({ name: "x" }) })).status, 403);
    assert.equal((await fetch(`${s.base}/api/tokens`, { method: "POST", headers: { ...cookie, ...XRW, ...J }, body: JSON.stringify({}) })).status, 400);
    assert.equal((await fetch(`${s.base}/api/tokens`, { method: "POST", headers: { ...cookie, ...XRW, ...J }, body: JSON.stringify({ name: "x", days: 999 }) })).status, 400);

    const created = await fetch(`${s.base}/api/tokens`, { method: "POST", headers: { ...cookie, ...XRW, ...J }, body: JSON.stringify({ name: "Claude Code", days: 30 }) });
    assert.equal(created.status, 201);
    const t = (await created.json()) as { token: string; id: string; expires: string; hash?: string };
    assert.match(t.token, /^pvt_[A-Za-z0-9_-]{40,}$/);
    assert.equal(t.hash, undefined);
    assert.ok(Date.parse(t.expires) > Date.now());

    // Klartext steht nicht auf der Platte, nur der Hash
    const file = await readFile(path.join(s.dir, "data", "tokens.json"), "utf8");
    assert.equal(file.includes(t.token), false);
    assert.ok(file.includes('"hash"'));

    const list = (await fetch(`${s.base}/api/tokens`, { headers: cookie }).then((r) => r.json())) as { name: string; hash?: string }[];
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "Claude Code");
    assert.equal(list[0].hash, undefined);

    // REST mit Token
    const bearer = { Authorization: `Bearer ${t.token}` };
    assert.equal((await fetch(`${s.base}/api/prompts`, { headers: bearer })).status, 200);
    assert.equal((await fetch(`${s.base}/api/prompts`, { headers: { Authorization: "Bearer pvt_falsch" } })).status, 401);
    // Token darf keine Tokens verwalten
    assert.equal((await fetch(`${s.base}/api/tokens`, { headers: bearer })).status, 403);
    assert.equal((await fetch(`${s.base}/api/tokens`, { method: "POST", headers: { ...bearer, ...J }, body: JSON.stringify({ name: "n" }) })).status, 403);
    // Session-Cookie gilt nicht für MCP
    assert.equal((await fetch(`${s.base}/mcp`, { method: "POST", headers: { ...cookie, ...J }, body: "{}" })).status, 401);

    // MCP mit echtem Client
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${s.base}/mcp`), { requestInit: { headers: bearer } }));
    assert.equal((await client.listTools()).tools.length, 6);
    await client.close();

    // Widerruf
    assert.equal((await fetch(`${s.base}/api/tokens/${t.id}`, { method: "DELETE", headers: { ...cookie, ...XRW } })).status, 204);
    assert.equal((await fetch(`${s.base}/api/tokens/${t.id}`, { method: "DELETE", headers: { ...cookie, ...XRW } })).status, 404);
    assert.equal((await fetch(`${s.base}/api/prompts`, { headers: bearer })).status, 401);
    assert.equal((await fetch(`${s.base}/mcp`, { method: "POST", headers: { ...bearer, ...J }, body: "{}" })).status, 401);

    // Ablauf: Token mit abgelaufenem Datum wird abgelehnt
    const { token: t2 } = await s.tokens.create("sebastian@example.com", "kurz", 1);
    assert.equal((await fetch(`${s.base}/api/prompts`, { headers: { Authorization: `Bearer ${t2}` } })).status, 200);
    (s.tokens as unknown as { tokens: { expires?: string }[] }).tokens.at(-1)!.expires = new Date(Date.now() - 1000).toISOString();
    assert.equal((await fetch(`${s.base}/api/prompts`, { headers: { Authorization: `Bearer ${t2}` } })).status, 401);

    // Tokens überleben einen Neustart (neue TokenStore-Instanz liest die Datei)
    const { token: t3 } = await s.tokens.create("sebastian@example.com", "persistent", 0);
    const again = new TokenStore(path.join(s.dir, "data", "tokens.json"));
    await again.init();
    assert.ok(again.verify(t3));

    // Logout
    assert.equal((await fetch(`${s.base}/auth/logout`, { method: "POST", headers: cookie })).status, 403);
    assert.equal((await fetch(`${s.base}/auth/logout`, { method: "POST", headers: { ...cookie, ...XRW } })).status, 204);
  } finally { await s.close(); }
});

test("Tokens sind pro Benutzer getrennt", async () => {
  const s = await setup("sebastian@example.com,zweite@example.com");
  try {
    const a = await s.login(me);
    const b = await s.login({ preferred_username: "zweite@example.com", name: "Zweite", oid: "oid-3" });
    const J = { "Content-Type": "application/json", ...XRW };
    const ta = (await fetch(`${s.base}/api/tokens`, { method: "POST", headers: { Cookie: a.session!, ...J }, body: JSON.stringify({ name: "a" }) }).then((r) => r.json())) as { id: string };
    assert.equal(((await fetch(`${s.base}/api/tokens`, { headers: { Cookie: b.session! } }).then((r) => r.json())) as unknown[]).length, 0);
    assert.equal((await fetch(`${s.base}/api/tokens/${ta.id}`, { method: "DELETE", headers: { Cookie: b.session!, ...XRW } })).status, 404);
  } finally { await s.close(); }
});

test("Session-Secret wird erzeugt und wiederverwendet", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pvs-"));
  try {
    const a = await loadSessionSecret(dir);
    assert.ok(a.length >= 32);
    assert.equal(await loadSessionSecret(dir), a);
    assert.equal(await loadSessionSecret(dir, "e".repeat(40)), "e".repeat(40));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Administratoren: per Rolle oder Liste, normale Benutzer ohne Einstellungen, CSRF-Header, erster Benutzer wird Administrator", async () => {
  const s = await setup("user@example.com,boss@example.com", "", { ADMIN_ROLE: "PromptVault.Admin", ADMIN_USERS: "chef@example.com" });
  try {
    const user = await s.login({ preferred_username: "user@example.com", name: "U", oid: "o-u" });
    const meUser = await fetch(`${s.base}/api/me`, { headers: { Cookie: user.session! } }).then((r) => r.json()) as { admin: boolean };
    assert.equal(meUser.admin, false);
    assert.equal((await fetch(`${s.base}/api/settings`, { headers: { Cookie: user.session! } })).status, 403);

    const byRole = await s.login({ preferred_username: "boss@example.com", name: "B", oid: "o-b", roles: ["PromptVault.Admin"] });
    const c = { Cookie: byRole.session! };
    assert.equal((await fetch(`${s.base}/api/settings`, { headers: c })).status, 200);
    const body = JSON.stringify({ allowedUsers: ["user@example.com", "boss@example.com", "neu@example.com"] });
    assert.equal((await fetch(`${s.base}/api/settings/access`, { method: "PUT", headers: { ...c, "Content-Type": "application/json" }, body })).status, 403, "ohne CSRF-Header");
    // ALLOWED_USERS ist per Env gesetzt -> 409; erlaubt ist das Ändern der Rollen nicht (ADMIN_ROLE per Env)
    assert.equal((await fetch(`${s.base}/api/settings/access`, { method: "PUT", headers: { ...c, ...XRW, "Content-Type": "application/json" }, body })).status, 409);

    // Administrator nur über die Liste (nicht in ALLOWED_USERS, ohne Rolle) darf sich anmelden
    const byList = await s.login({ preferred_username: "chef@example.com", name: "C", oid: "o-c" });
    assert.equal(byList.res.status, 302);
    assert.equal((await fetch(`${s.base}/api/settings`, { headers: { Cookie: byList.session! } })).status, 200);
  } finally { await s.close(); }

  // Noch kein Administrator festgelegt: der erste berechtigte Benutzer wird Administrator und gemerkt, der zweite nicht
  const t = await setup("erster@example.com,zweiter@example.com");
  try {
    const a = await t.login({ preferred_username: "erster@example.com", name: "E", oid: "o-1" });
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { Cookie: a.session! } }).then((r) => r.json()) as { admin: boolean }).admin, true);
    assert.deepEqual(t.kit.settings.get().adminUsers, ["erster@example.com"]);
    const b = await t.login({ preferred_username: "zweiter@example.com", name: "Z", oid: "o-2" });
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { Cookie: b.session! } }).then((r) => r.json()) as { admin: boolean }).admin, false);
    assert.equal((await fetch(`${t.base}/api/settings`, { headers: { Cookie: b.session! } })).status, 403);
  } finally { await t.close(); }
});
