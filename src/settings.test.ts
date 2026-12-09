import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { makeApp } from "./testkit.js";
import { HttpError, validateRepoUrl, validatePublicUrl } from "./ops.js";
import { newSetupCode } from "./setup.js";

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" });
const J = { "Content-Type": "application/json" };
const TOKEN = "notfall-token-0123456789";
const A = { Authorization: `Bearer ${TOKEN}`, ...J };
const CODE = { "X-Setup-Code": "TEST-CODE-1234", ...J };

/** Mock für Entra-Login (Geräte-Code) und Microsoft Graph, mit Aufrufprotokoll. */
async function mockMicrosoft(opts: { pendingPolls?: number; decline?: boolean; existingApp?: boolean; spFailsFirst?: number } = {}) {
  const calls: string[] = [];
  let polls = 0;
  let spFails = opts.spFailsFirst ?? 0;
  const apps: Record<string, any>[] = opts.existingApp
    ? [{ id: "obj-1", appId: "client-1", appRoles: [{ id: "r-user", value: "PromptVault.User", displayName: "u", description: "d", isEnabled: true, allowedMemberTypes: ["User"] }], web: { redirectUris: ["https://alt.example/auth/callback"] } }]
    : [];
  const sps: Record<string, any>[] = [];
  const assigned: Record<string, any>[] = [];
  let lastBody: Record<string, any> = {};
  let spPatch: Record<string, any> = {};
  let base = "";
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    let raw = "";
    for await (const c of req) raw += c;
    const json = (code: number, body: unknown) => { res.statusCode = code; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(body)); };
    const p = url.pathname;
    calls.push(`${req.method} ${p}`);
    if (p === "/organizations/oauth2/v2.0/devicecode") {
      return json(200, { device_code: "dev-123", user_code: "ABCD-EFGH", verification_uri: "https://microsoft.com/devicelogin", expires_in: 900, interval: 0 });
    }
    if (p === "/organizations/oauth2/v2.0/token") {
      if (opts.decline) return json(400, { error: "authorization_declined" });
      if (polls++ < (opts.pendingPolls ?? 0)) return json(400, { error: "authorization_pending" });
      return json(200, { access_token: "GRAPH-ADMIN-TOKEN" });
    }
    if (p.startsWith("/graph/")) {
      if (req.headers.authorization !== "Bearer GRAPH-ADMIN-TOKEN") return json(401, { error: { message: "unauthorized" } });
      const g = p.slice("/graph".length);
      const body = raw ? JSON.parse(raw) : {};
      if (g === "/me") return json(200, { id: "oid-admin", userPrincipalName: "Admin@Example.com" });
      if (g === "/organization") return json(200, { value: [{ id: "tenant-xyz" }] });
      if (g === "/applications" && req.method === "GET") return json(200, { value: apps });
      if (g === "/applications" && req.method === "POST") { lastBody = body; const a = { id: "obj-1", appId: "client-1", ...body }; apps.push(a); return json(201, a); }
      if (g === "/applications/obj-1" && req.method === "PATCH") { lastBody = body; Object.assign(apps[0], body); return json(204, {}); }
      if (g === "/servicePrincipals" && req.method === "GET") return json(200, { value: sps });
      if (g === "/servicePrincipals" && req.method === "POST") {
        if (spFails-- > 0) return json(404, { error: { message: "Resource does not exist (replication)" } });
        const sp = { id: "sp-1", appId: body.appId }; sps.push(sp); return json(201, sp);
      }
      if (g === "/servicePrincipals/sp-1" && req.method === "PATCH") { spPatch = body; return json(204, {}); }
      if (g === "/servicePrincipals/sp-1/appRoleAssignedTo" && req.method === "GET") return json(200, { value: assigned });
      if (g === "/servicePrincipals/sp-1/appRoleAssignedTo" && req.method === "POST") { assigned.push(body); return json(201, body); }
      if (g === "/applications/obj-1/addPassword") return json(200, { secretText: "NEUES-CLIENT-SECRET", endDateTime: "2028-12-09T00:00:00Z" });
    }
    json(404, { error: { message: `unbekannt ${p}` } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    endpoints: { loginBase: base, graphBase: `${base}/graph` },
    calls, apps, sps, assigned, spPatch: () => spPatch, lastBody: () => lastBody,
    close: () => server.close(),
  };
}

async function bareRepo(base: string, name: string) {
  const bare = path.join(base, `${name}.git`);
  git(base, "init", "-q", "--bare", "-b", "main", bare);
  return bare;
}

test("Hilfsfunktionen: URL-Prüfung, Setup-Code", () => {
  assert.equal(validateRepoUrl("https://github.com/a/b.git"), "https://github.com/a/b.git");
  for (const bad of ["--upload-pack=evil", "git@github.com:a/b.git", "ext::sh -c id", "/etc/passwd", "file:///tmp/x", "http://a b", ""]) {
    assert.throws(() => validateRepoUrl(bad), HttpError, bad);
  }
  assert.equal(validateRepoUrl("/tmp/lokal.git", true), "/tmp/lokal.git");
  assert.throws(() => validateRepoUrl("--evil", true), HttpError);
  assert.equal(validatePublicUrl("https://vault.example.com/pfad?x=1"), "https://vault.example.com");
  assert.throws(() => validatePublicUrl("ftp://x"), HttpError);
  assert.throws(() => validatePublicUrl("kein url"), HttpError);
  const c = newSetupCode();
  assert.match(c, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  assert.notEqual(c, newSetupCode());
});

test("Einrichtungsmodus: Code-Schutz, Sperre nach Fehlversuchen, API gesperrt", async () => {
  const k = await makeApp({ prepareStore: false });
  try {
    assert.deepEqual(await fetch(`${k.base}/auth/config`).then((r) => r.json()), { entra: false, setup: true });
    assert.equal((await fetch(`${k.base}/api/prompts`)).status, 401);
    assert.equal((await fetch(`${k.base}/mcp`, { method: "POST", headers: J, body: "{}" })).status, 401);
    assert.equal((await fetch(`${k.base}/setup/state`)).status, 403);
    assert.equal((await fetch(`${k.base}/setup/state`, { headers: { "X-Setup-Code": "FALSCH" } })).status, 403);
    const ok = await fetch(`${k.base}/setup/state`, { headers: CODE });
    assert.equal(ok.status, 200);
    const st = await ok.json() as { setup: boolean; publicUrlGuess: string; repoReady: boolean };
    assert.equal(st.setup, true);
    assert.equal(st.publicUrlGuess, k.base);
    assert.equal(st.repoReady, false);
    // Groß-/Kleinschreibung und Leerraum des Codes sind egal
    assert.equal((await fetch(`${k.base}/setup/state`, { headers: { "X-Setup-Code": " test-code-1234 " } })).status, 200);
    // Fehlversuche -> Sperre (auch für den richtigen Code)
    for (let i = 0; i < 8; i++) await fetch(`${k.base}/setup/state`, { headers: { "X-Setup-Code": "RATEN" + i } });
    assert.equal((await fetch(`${k.base}/setup/state`, { headers: CODE })).status, 429);
  } finally { await k.close(); }
});

test("Einrichtungsmodus: Daten-Repo einrichten, Fehler ohne Geheimnisse, Speicher wird frei", async () => {
  const k = await makeApp({ prepareStore: false });
  const base = await mkdtemp(path.join(tmpdir(), "pvr-"));
  try {
    assert.equal((await fetch(`${k.base}/setup/repo`, { method: "POST", headers: CODE, body: JSON.stringify({ url: "--evil" }) })).status, 400);
    const bad = await fetch(`${k.base}/setup/repo`, { method: "POST", headers: CODE, body: JSON.stringify({ url: path.join(base, "gibt-es-nicht.git"), token: "SECRET-TOKEN-XYZ" }) });
    assert.equal(bad.status, 400);
    assert.equal((await bad.text()).includes("SECRET-TOKEN-XYZ"), false);
    assert.equal(k.store.isReady(), false);

    const bare = await bareRepo(base, "daten");
    const r = await fetch(`${k.base}/setup/repo`, { method: "POST", headers: CODE, body: JSON.stringify({ url: bare, token: "tok-abc", userName: "Vault", userEmail: "v@e.x" }) });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, ready: true });
    assert.equal(k.store.isReady(), true);
    // Token verschlüsselt abgelegt, nicht im Klartext
    const raw = await readFile(path.join(k.dataDir, "settings.json"), "utf8");
    assert.equal(raw.includes("tok-abc"), false);
    assert.ok(raw.includes("enc:v1:"));
    assert.ok((await readdir(path.join(k.dataDir, "repo"))).includes(".git"));
  } finally { await k.close(); await rm(base, { recursive: true, force: true }); }
});

test("Einrichtungsmodus: Entra-App per Geräte-Code anlegen, Einrichtung schließt sich", async () => {
  const ms = await mockMicrosoft({ pendingPolls: 2, spFailsFirst: 2 });
  const k = await makeApp({ prepareStore: false, endpoints: ms.endpoints });
  try {
    const start = await fetch(`${k.base}/setup/entra/device/start`, { method: "POST", headers: CODE, body: JSON.stringify({ publicUrl: "https://vault.example.com/" }) });
    assert.equal(start.status, 200);
    const s = await start.json() as { sessionId: string; userCode: string; verificationUri: string; publicUrl: string };
    assert.equal(s.userCode, "ABCD-EFGH");
    assert.equal(s.publicUrl, "https://vault.example.com");

    const poll = async () => (await fetch(`${k.base}/setup/entra/device/poll`, { method: "POST", headers: CODE, body: JSON.stringify({ sessionId: s.sessionId }) })).json() as Promise<Record<string, unknown>>;
    assert.equal((await poll()).status, "pending");
    assert.equal((await poll()).status, "pending");
    const done = await poll();
    assert.equal(done.status, "done");
    assert.equal(done.adminUpn, "Admin@Example.com");
    assert.equal(done.createdApp, true);
    assert.equal(JSON.stringify(done).includes("NEUES-CLIENT-SECRET"), false, "Secret darf nie an den Browser gehen");

    // Was an Graph geschickt wurde
    const app = ms.apps[0];
    assert.equal(app.displayName, "Prompt Vault");
    assert.equal(app.signInAudience, "AzureADMyOrg");
    assert.deepEqual(app.web.redirectUris, ["https://vault.example.com/auth/callback"]);
    assert.deepEqual(app.appRoles.map((r: any) => r.value).sort(), ["PromptVault.Admin", "PromptVault.User"]);
    assert.equal(ms.spPatch().appRoleAssignmentRequired, true);
    assert.equal(ms.assigned.length, 2);
    assert.ok(ms.assigned.every((a) => a.principalId === "oid-admin" && a.resourceId === "sp-1"));
    assert.ok(ms.calls.filter((c) => c === "POST /graph/servicePrincipals").length >= 3, "Wiederholung bei Replikationsverzug");

    // Gespeichert: Entra-Daten, Admin, Rollen; Secret verschlüsselt
    const cfg = k.config.get();
    assert.deepEqual(cfg.entra, { tenantId: "tenant-xyz", clientId: "client-1", clientSecret: "NEUES-CLIENT-SECRET" });
    assert.equal(cfg.publicUrl, "https://vault.example.com");
    assert.equal(cfg.requiredRole, "PromptVault.User");
    assert.equal(cfg.adminRole, "PromptVault.Admin");
    assert.ok(cfg.adminUsers.includes("admin@example.com") && cfg.adminUsers.includes("oid-admin"));
    assert.equal((await readFile(path.join(k.dataDir, "settings.json"), "utf8")).includes("NEUES-CLIENT-SECRET"), false);

    // Einrichtung ist jetzt zu; Anmeldung ist aktiv und zeigt auf die neue App
    assert.equal((await fetch(`${k.base}/setup/state`, { headers: CODE })).status, 404);
    assert.deepEqual(await fetch(`${k.base}/auth/config`).then((r) => r.json()), { entra: true, setup: false });
    const login = await fetch(`${k.base}/auth/login`, { redirect: "manual" });
    assert.equal(login.status, 302);
    const loc = new URL(login.headers.get("location")!);
    assert.ok(loc.pathname.startsWith("/tenant-xyz/oauth2/v2.0/authorize"));
    assert.equal(loc.searchParams.get("client_id"), "client-1");
    assert.equal(loc.searchParams.get("redirect_uri"), "https://vault.example.com/auth/callback");
    assert.match(login.headers.get("set-cookie") ?? "", /Secure/); // https-Adresse -> Secure-Cookie
  } finally { await k.close(); ms.close(); }
});

test("Entra-Anlage: vorhandene App wird ergänzt (Rolle, Redirect-URI), Fehlerfälle", async () => {
  const ms = await mockMicrosoft({ existingApp: true });
  const k = await makeApp({ prepareStore: false, endpoints: ms.endpoints });
  try {
    const s = await (await fetch(`${k.base}/setup/entra/device/start`, { method: "POST", headers: CODE, body: JSON.stringify({ publicUrl: "https://neu.example.com" }) })).json() as { sessionId: string };
    const done = await (await fetch(`${k.base}/setup/entra/device/poll`, { method: "POST", headers: CODE, body: JSON.stringify({ sessionId: s.sessionId }) })).json() as Record<string, unknown>;
    assert.equal(done.status, "done");
    assert.equal(done.createdApp, false);
    assert.ok(!ms.calls.includes("POST /graph/applications"), "keine zweite App");
    const patch = ms.lastBody();
    assert.deepEqual(patch.appRoles.map((r: any) => r.value).sort(), ["PromptVault.Admin", "PromptVault.User"]);
    assert.equal(patch.appRoles.filter((r: any) => r.value === "PromptVault.User")[0].id, "r-user", "vorhandene Rolle behält ihre ID");
    assert.deepEqual(patch.web.redirectUris, ["https://alt.example/auth/callback", "https://neu.example.com/auth/callback"]);
    assert.equal(ms.assigned.length, 2);

    // unbekannte Sitzung
    const unknown = await fetch(`${k.base}/setup/entra/device/poll`, { method: "POST", headers: CODE, body: JSON.stringify({ sessionId: "nope" }) });
    assert.equal(unknown.status, 404);
  } finally { await k.close(); ms.close(); }

  const dec = await mockMicrosoft({ decline: true });
  const k2 = await makeApp({ prepareStore: false, endpoints: dec.endpoints });
  try {
    const s = await (await fetch(`${k2.base}/setup/entra/device/start`, { method: "POST", headers: CODE, body: JSON.stringify({ publicUrl: "https://x.example.com" }) })).json() as { sessionId: string };
    const r = await (await fetch(`${k2.base}/setup/entra/device/poll`, { method: "POST", headers: CODE, body: JSON.stringify({ sessionId: s.sessionId }) })).json() as { status: string; message: string };
    assert.equal(r.status, "error");
    assert.match(r.message, /abgelehnt/);
    assert.equal(k2.config.get().entra, undefined);
    assert.equal(k2.config.needsSetup(), true);
    // ungültige Adresse
    assert.equal((await fetch(`${k2.base}/setup/entra/device/start`, { method: "POST", headers: CODE, body: JSON.stringify({ publicUrl: "kein url" }) })).status, 400);
  } finally { await k2.close(); dec.close(); }
});

test("Einrichtungsmodus: Entra von Hand eintragen", async () => {
  const k = await makeApp({ prepareStore: false });
  try {
    const miss = await fetch(`${k.base}/setup/entra/manual`, { method: "POST", headers: CODE, body: JSON.stringify({ tenantId: "t" }) });
    assert.equal(miss.status, 400);
    assert.equal(k.config.needsSetup(), true);
    const ok = await fetch(`${k.base}/setup/entra/manual`, { method: "POST", headers: CODE, body: JSON.stringify({ tenantId: "t", clientId: "c", clientSecret: "s", publicUrl: "https://v.example.com", requiredRole: "", allowedUsers: ["a@b.c"] }) });
    assert.equal(ok.status, 200);
    const c = k.config.get();
    assert.equal(c.entra?.clientId, "c");
    assert.deepEqual(c.allowedUsers, ["a@b.c"]);
    assert.equal(c.requiredRole, undefined);
    assert.equal(k.config.needsSetup(), false);
  } finally { await k.close(); }
});

test("Settings-API: Berechtigung, Ansicht ohne Geheimnisse, Zugang ändern, Env-Sperre, Absicherung", async () => {
  const k = await makeApp({
    env: { AUTH_TOKEN: TOKEN, ENTRA_TENANT_ID: "t", ENTRA_CLIENT_ID: "c", ENTRA_CLIENT_SECRET: "GEHEIM-SECRET", PUBLIC_URL: "https://v.example.com", REQUIRED_ROLE: "PromptVault.User" },
    settings: { adminUsers: ["boss@example.com"] },
  });
  try {
    assert.equal((await fetch(`${k.base}/api/settings`)).status, 401);
    const { token: apiTok } = await k.tokens.create("boss@example.com", "t", 30);
    assert.equal((await fetch(`${k.base}/api/settings`, { headers: { Authorization: `Bearer ${apiTok}` } })).status, 403, "API-Token ist kein Administrator");

    const v = await fetch(`${k.base}/api/settings`, { headers: A });
    assert.equal(v.status, 200);
    const text = await v.text();
    assert.equal(text.includes("GEHEIM-SECRET"), false);
    const view = JSON.parse(text);
    assert.equal(view.entra.hasSecret, true);
    assert.equal(view.entra.clientId, "c");
    assert.equal(view.sources.clientSecret, "env");
    assert.equal(view.sources.requiredRole, "env");
    assert.deepEqual(view.adminUsers, ["boss@example.com"]);
    assert.equal(view.emergencyToken, true);

    const put = (p: string, body: unknown) => fetch(`${k.base}/api/settings/${p}`, { method: "PUT", headers: A, body: JSON.stringify(body) });
    // per Env festgelegt -> 409
    const locked = await put("access", { requiredRole: "Andere.Rolle" });
    assert.equal(locked.status, 409);
    assert.match((await locked.json() as { error: string }).error, /Umgebungsvariable/);
    // erlaubte Benutzer ändern ist erlaubt (nicht per Env gesetzt)
    const ok = await put("access", { allowedUsers: ["x@example.com", " y@example.com ", "x@example.com"], adminRole: "PromptVault.Admin" });
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json() as { allowedUsers: string[] }).allowedUsers, ["x@example.com", "y@example.com"]);
    assert.equal(k.config.get().adminRole, "PromptVault.Admin");
    // Admin-Liste leeren geht, solange die Admin-Rolle bleibt; ohne beides -> 400 + Rollback
    assert.equal((await put("access", { adminUsers: [] })).status, 200);
    const noAdmin = await put("access", { adminUsers: [], adminRole: "" });
    assert.equal(noAdmin.status, 400);
    assert.match((await noAdmin.json() as { error: string }).error, /Administrator/);
    assert.equal(k.config.get().adminRole, "PromptVault.Admin", "Rollback");
    assert.equal((await put("access", { allowedUsers: "kein-array" })).status, 400);
    // Entra von Hand: Env-gesperrte Felder
    assert.equal((await put("entra", { clientId: "andere" })).status, 409);
    assert.equal((await put("entra", {})).status, 200);
    // Schreibzugriffe über Bearer brauchen keinen CSRF-Header; Session ohne Header wird in auth.test geprüft
  } finally { await k.close(); }
});

test("Settings-API: Daten-Repo ändern (Prüfung, Umzug, Token nie im Klartext), Speicher ohne Repo -> 409", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "pvs-"));
  const k = await makeApp({ env: { AUTH_TOKEN: TOKEN }, prepareStore: false });
  try {
    // Speicher noch nicht eingerichtet
    const early = await fetch(`${k.base}/api/prompts`, { headers: A });
    assert.equal(early.status, 409);
    assert.match((await early.json() as { error: string }).error, /nicht eingerichtet/);
    assert.equal((await fetch(`${k.base}/api/me`, { headers: A }).then((r) => r.json()) as { repoReady: boolean }).repoReady, false);

    const put = (body: unknown) => fetch(`${k.base}/api/settings/repo`, { method: "PUT", headers: A, body: JSON.stringify(body) });
    const none = await put({ token: "x" });
    assert.equal(none.status, 400);

    const a = await bareRepo(base, "a");
    const b = await bareRepo(base, "b");
    const r1 = await put({ url: a, token: "TOKEN-GEHEIM-1", userName: "Vault", userEmail: "v@e.x" });
    assert.equal(r1.status, 200);
    const t1 = await r1.text();
    assert.equal(t1.includes("TOKEN-GEHEIM-1"), false);
    assert.equal(JSON.parse(t1).repo.hasToken, true);
    assert.equal(JSON.parse(t1).repo.ready, true);
    const created = await fetch(`${k.base}/api/prompts`, { method: "POST", headers: A, body: JSON.stringify({ title: "Im Repo A", content: "x" }) });
    assert.equal(created.status, 201);
    assert.ok(git(a, "log", "main", "--format=%s").includes("add prompt: Im Repo A"));

    // Umzug auf Repo B: Token bleibt (nicht erneut angegeben), alter Klon wird beiseitegelegt
    const r2 = await put({ url: b });
    assert.equal(r2.status, 200);
    assert.equal(k.config.get().repo?.token, "TOKEN-GEHEIM-1");
    assert.equal((await fetch(`${k.base}/api/prompts`, { headers: A }).then((r) => r.json()) as unknown[]).length, 0);
    assert.ok((await readdir(k.dataDir)).some((n) => n.startsWith("repo.alt-")));
    // ungültig -> 400, bestehende Einstellung bleibt
    const bad = await put({ url: path.join(base, "nix.git") });
    assert.equal(bad.status, 400);
    assert.equal(k.config.get().repo?.url, b);
    // Token entfernen
    assert.equal((await put({ removeToken: true })).status, 200);
    assert.equal(k.config.get().repo?.token, undefined);
  } finally { await k.close(); await rm(base, { recursive: true, force: true }); }

  // Env-gesperrt: REPO_URL aus der Umgebung
  const bare = await mkdtemp(path.join(tmpdir(), "pvs2-"));
  const repoA = await bareRepo(bare, "env");
  const k2 = await makeApp({ env: { AUTH_TOKEN: TOKEN, REPO_URL: repoA }, prepareStore: false });
  try {
    await k2.repo.apply(k2.config.get().repo);
    const other = await bareRepo(bare, "andere");
    const r = await fetch(`${k2.base}/api/settings/repo`, { method: "PUT", headers: A, body: JSON.stringify({ url: other }) });
    assert.equal(r.status, 409);
    assert.equal(k2.config.get().repo?.url, repoA);
    assert.equal((await fetch(`${k2.base}/api/settings`, { headers: A }).then((x) => x.json()) as { sources: Record<string, string> }).sources.repoUrl, "env");
  } finally { await k2.close(); await rm(bare, { recursive: true, force: true }); }
});

test("Persistenz: Einstellungen überleben einen Neustart (neue Instanzen lesen die Datei)", async () => {
  const k = await makeApp({ env: { AUTH_TOKEN: TOKEN } });
  try {
    await fetch(`${k.base}/api/settings/access`, { method: "PUT", headers: A, body: JSON.stringify({ allowedUsers: ["p@example.com"] }) });
    const { SettingsStore } = await import("./settings.js");
    const again = new SettingsStore(path.join(k.dataDir, "settings.json"), "test-key");
    await again.load();
    assert.deepEqual(again.get().allowedUsers, ["p@example.com"]);
    await writeFile(path.join(k.dataDir, "settings.json"), "{kaputt", "utf8");
    const broken = new SettingsStore(path.join(k.dataDir, "settings.json"), "test-key");
    await broken.load();
    assert.deepEqual(broken.get(), {});
  } finally { await k.close(); }
});
