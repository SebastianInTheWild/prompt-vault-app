import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { SettingsStore } from "./settings.js";
import { ConfigService } from "./config.js";
import { RepoManager, normalizeUrl } from "./repo.js";
import { PromptStore, NotReadyError } from "./store.js";
import { redact } from "./git.js";

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" });
const tmp = () => mkdtemp(path.join(tmpdir(), "pvc-"));

test("Settings: Secrets verschlüsselt auf der Platte, Roundtrip, falscher Schlüssel", async () => {
  const dir = await tmp();
  try {
    const f = path.join(dir, "settings.json");
    const s = new SettingsStore(f, "schluessel-1");
    await s.update((x) => {
      x.publicUrl = "https://vault.example";
      x.entra = { tenantId: "t", clientId: "c", clientSecret: "GEHEIMES-SECRET" };
      x.repo = { url: "https://github.com/a/b.git", token: "ghp_GEHEIM" };
    });
    const raw = await readFile(f, "utf8");
    assert.equal(raw.includes("GEHEIMES-SECRET"), false);
    assert.equal(raw.includes("ghp_GEHEIM"), false);
    assert.ok(raw.includes("enc:v1:"));
    assert.ok(raw.includes("vault.example")); // Unkritisches bleibt lesbar

    const again = new SettingsStore(f, "schluessel-1");
    await again.load();
    assert.equal(again.get().entra?.clientSecret, "GEHEIMES-SECRET");
    assert.equal(again.get().repo?.token, "ghp_GEHEIM");

    const wrong = new SettingsStore(f, "anderer-schluessel");
    await wrong.load();
    assert.equal(wrong.get().entra?.clientSecret, undefined);
    assert.equal(wrong.get().publicUrl, "https://vault.example");

    // get() liefert Kopien
    const g = again.get();
    g.publicUrl = "x";
    assert.equal(again.get().publicUrl, "https://vault.example");
    if (process.platform !== "win32") assert.equal((await stat(f)).mode & 0o777, 0o600);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Config: Umgebung schlägt Einstellungen, Quellen, Standardrolle, needsSetup", async () => {
  const dir = await tmp();
  try {
    const s = new SettingsStore(path.join(dir, "s.json"), "k");
    await s.update((x) => {
      x.publicUrl = "https://aus-settings.example/";
      x.entra = { tenantId: "t-s", clientId: "c-s", clientSecret: "x-s", adminRole: "PromptVault.Admin" };
      x.adminUsers = ["Admin@Example.com"];
      x.repo = { url: "https://github.com/s/s.git", token: "tok-s", userName: "Settings" };
    });
    const none = new ConfigService({}, new SettingsStore(path.join(dir, "leer.json"), "k"));
    assert.equal(none.needsSetup(), true);
    assert.equal(none.get().requiredRole, "PromptVault.User");
    assert.equal(none.get().entra, undefined);

    const c = new ConfigService({}, s).get();
    assert.equal(c.publicUrl, "https://aus-settings.example");
    assert.deepEqual(c.entra, { tenantId: "t-s", clientId: "c-s", clientSecret: "x-s" });
    assert.equal(c.sources.clientSecret, "settings");
    assert.deepEqual(c.adminUsers, ["admin@example.com"]);
    assert.equal(c.repo?.userName, "Settings");
    assert.equal(c.repo?.userEmail, "prompt-vault@localhost");
    assert.equal(new ConfigService({}, s).needsSetup(), false);

    const o = new ConfigService({ ENTRA_CLIENT_ID: "c-env", REPO_URL: "https://github.com/e/e.git", GITHUB_TOKEN: "tok-env", REQUIRED_ROLE: "none", ADMIN_USERS: "Env@X.de", AUTH_TOKEN: "a".repeat(20) }, s).get();
    assert.equal(o.entra?.clientId, "c-env");
    assert.equal(o.entra?.tenantId, "t-s");
    assert.equal(o.sources.clientId, "env");
    assert.equal(o.sources.tenantId, "settings");
    assert.equal(o.requiredRole, undefined); // leer gesetzt = Rollenprüfung aus
    assert.equal(o.repo?.url, "https://github.com/e/e.git");
    assert.equal(o.repo?.token, "tok-env");
    assert.deepEqual(o.adminUsers.sort(), ["admin@example.com", "env@x.de"]);
    assert.ok(o.legacyToken);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("normalizeUrl und redact", () => {
  assert.equal(normalizeUrl("https://x-access-token:pw@GitHub.com/A/B.git/"), "https://github.com/a/b");
  assert.equal(normalizeUrl("https://github.com/a/b"), normalizeUrl("https://github.com/a/b.git"));
  assert.equal(redact("fatal: https://user:pw@github.com/a/b.git nicht gefunden SECRET123", "SECRET123"), "fatal: https://***@github.com/a/b.git nicht gefunden ***");
});

test("Store: unkonfiguriert lehnt ab, configure() schaltet frei", async () => {
  const dir = await tmp();
  try {
    const s = new PromptStore();
    assert.equal(s.isReady(), false);
    await assert.rejects(s.list(), NotReadyError);
    await assert.rejects(s.create({ title: "x", content: "y" }), NotReadyError);
    await assert.rejects(s.update("x", { title: "z" }), NotReadyError);
    s.configure({ dir: path.join(dir, "p"), gitEnabled: false, gitPush: false });
    await s.init();
    assert.equal((await s.create({ title: "ok", content: "y" })).id, "ok");
    s.configure(null);
    await assert.rejects(s.get("ok"), NotReadyError);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

async function bareWithPrompt(base: string, name: string, promptTitle?: string) {
  const bare = path.join(base, `${name}.git`);
  git(base, "init", "-q", "--bare", "-b", "main", bare);
  if (promptTitle) {
    const seed = path.join(base, `${name}-seed`);
    git(base, "clone", "-q", bare, seed);
    for (const [k, v] of [["user.name", "T"], ["user.email", "t@e.x"], ["commit.gpgsign", "false"]]) git(seed, "config", k, v);
    await writeFile(path.join(seed, "README.md"), "daten\n");
    git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "init"); git(seed, "push", "-q", "origin", "HEAD:main");
  }
  return bare;
}

test("RepoManager: Clone (leeres und gefülltes Repo), Push, URL-Wechsel legt Klon beiseite", async () => {
  const base = await tmp();
  try {
    const empty = await bareWithPrompt(base, "leer");
    const full = await bareWithPrompt(base, "voll", "x");
    const data = path.join(base, "data");
    const store = new PromptStore();
    const rm_ = new RepoManager(data, store);

    // Fehlerfall: ungültige URL -> Fehler ohne Geheimnis
    await assert.rejects(rm_.check({ url: path.join(base, "gibt-es-nicht.git"), token: "SECRET-TOKEN" }), (e: Error) => !e.message.includes("SECRET-TOKEN"));
    await rm_.check({ url: empty });

    // leeres Repo: klonen, Prompt anlegen, pushen (ohne vorhandenen Branch)
    await rm_.apply({ url: empty, userName: "Vault", userEmail: "v@e.x" });
    assert.equal(store.isReady(), true);
    const a = await store.create({ title: "Erster", content: "Text" });
    assert.equal(a.id, "erster");
    assert.equal(git(empty, "log", "main", "--format=%s").trim(), "add prompt: Erster");
    assert.equal(git(path.join(data, "repo"), "log", "-1", "--format=%an <%ae>").trim(), "Vault <v@e.x>");

    // gleiche URL erneut: Klon bleibt erhalten
    await rm_.apply({ url: empty, userName: "Vault", userEmail: "v@e.x" });
    assert.equal((await store.list()).length, 1);

    // anderes Repo: alter Klon wird beiseitegelegt, neues geklont
    await rm_.apply({ url: full, userName: "Vault", userEmail: "v@e.x" });
    assert.equal((await store.list()).length, 0);
    const entries = await readdir(data);
    assert.ok(entries.some((n) => n.startsWith("repo.alt-")), "alter Klon fehlt: " + entries);
    assert.ok((await readFile(path.join(data, "repo", "README.md"), "utf8")).includes("daten"));
    await store.create({ title: "Zweiter", content: "x" });
    assert.ok(git(full, "log", "main", "--format=%s").includes("add prompt: Zweiter"));

    // ohne Konfiguration -> Speicher gesperrt
    await rm_.apply(undefined);
    assert.equal(store.isReady(), false);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("Config: leere Umgebungsvariablen (Compose reicht sie so durch) schalten nie die Rollenprüfung ab", async () => {
  const dir = await tmp();
  try {
    const s = new SettingsStore(path.join(dir, "s.json"), "k");
    const empty = { REQUIRED_ROLE: "", ADMIN_ROLE: "", ADMIN_USERS: "", ALLOWED_USERS: "", PUBLIC_URL: "", REPO_URL: "", GITHUB_TOKEN: "", AUTH_TOKEN: "", ENTRA_TENANT_ID: "", ENTRA_CLIENT_ID: "", ENTRA_CLIENT_SECRET: "", GIT_USER_NAME: "", GIT_USER_EMAIL: "", SETTINGS_KEY: "", SETUP_CODE: "" };
    const c = new ConfigService(empty, s);
    assert.equal(c.get().requiredRole, "PromptVault.User");
    assert.equal(c.get().sources.requiredRole, "default");
    assert.equal(c.get().legacyToken, undefined);
    assert.equal(c.get().repo, undefined);
    assert.equal(c.get().entra, undefined);
    assert.equal(c.needsSetup(), true);
    // Einstellung aus der Oberfläche wirkt, wenn die Umgebung leer ist
    await s.update((x) => { x.entra = { requiredRole: "Eigene.Rolle" }; });
    assert.equal(new ConfigService(empty, s).get().requiredRole, "Eigene.Rolle");
    // bewusst abschalten: "none"
    assert.equal(new ConfigService({ ...empty, REQUIRED_ROLE: "NONE" }, s).get().requiredRole, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
