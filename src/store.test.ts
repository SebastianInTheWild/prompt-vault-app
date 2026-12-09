import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PromptStore, slugify, isValidId } from "./store.js";
import { createApp } from "./app.js";
import { TokenStore } from "./auth.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

async function tmp() {
  return mkdtemp(path.join(tmpdir(), "pv-"));
}

async function gitRepo() {
  const root = await tmp();
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "commit.gpgsign", "false");
  const dir = path.join(root, "prompts");
  await mkdir(dir);
  return { root, dir };
}

test("slugify", () => {
  assert.equal(slugify("Größe & Übung: Äpfel"), "groesse-uebung-aepfel");
  assert.equal(slugify("  Hallo   Welt!  "), "hallo-welt");
  assert.equal(slugify("!!!"), "prompt");
  assert.ok(slugify("a".repeat(200)).length <= 80);
  assert.equal(slugify("Café"), "cafe");
});

test("ID-Validierung / Path-Traversal", async () => {
  assert.equal(isValidId("../etc/passwd"), false);
  assert.equal(isValidId("a/b"), false);
  assert.equal(isValidId("-x"), false);
  assert.equal(isValidId("ok-1"), true);
  const { root, dir } = await gitRepo();
  const s = new PromptStore({ dir, gitEnabled: false });
  await s.init();
  assert.equal(await s.get("../package"), null);
  assert.equal(await s.update("../x", { title: "x" }), null);
  assert.equal(await s.delete("../x"), false);
  await rm(root, { recursive: true, force: true });
});

test("create/get/list/tags/update/delete inkl. Git-Commits", async () => {
  const { root, dir } = await gitRepo();
  const s = new PromptStore({ dir, gitEnabled: true });
  await s.init();

  const a = await s.create({ title: "Übersetzer", content: "Übersetze bitte.", tags: [" B ", "a", "b"], description: "  " });
  assert.equal(a.id, "uebersetzer");
  assert.deepEqual(a.tags, ["a", "b"]);
  assert.equal(a.description, undefined);
  const b = await s.create({ title: "Übersetzer", content: "Zweiter", tags: ["a"], description: "Desc" });
  assert.equal(b.id, "uebersetzer-2");

  const got = await s.get("uebersetzer");
  assert.equal(got?.content, "Übersetze bitte.");
  assert.equal(got?.description, undefined);

  assert.equal((await s.list()).length, 2);
  assert.equal((await s.list({ tags: ["a", "b"] })).length, 1);
  assert.equal((await s.list({ tags: ["a"] })).length, 2);
  assert.equal((await s.list({ query: "ZWEITER" })).length, 1);
  assert.equal((await s.list({ query: "desc" })).length, 1);
  assert.deepEqual(await s.tags(), [{ tag: "a", count: 2 }, { tag: "b", count: 1 }]);

  await new Promise((r) => setTimeout(r, 5));
  const u = await s.update("uebersetzer", { content: "Neu", tags: ["x"] });
  assert.equal(u?.content, "Neu");
  assert.equal(u?.title, "Übersetzer");
  assert.deepEqual(u?.tags, ["x"]);
  assert.equal(u?.created, a.created);
  assert.ok(u!.updated > a.updated);
  assert.equal((await s.list())[0].id, "uebersetzer");
  assert.equal(await s.update("gibtsnicht", { title: "x" }), null);

  assert.equal(await s.delete("uebersetzer-2"), true);
  assert.equal(await s.delete("uebersetzer-2"), false);
  assert.equal(await s.get("uebersetzer-2"), null);

  const log = git(root, "log", "--format=%s").trim().split("\n");
  assert.deepEqual(log, [
    "delete prompt: Übersetzer",
    "update prompt: Übersetzer",
    "add prompt: Übersetzer",
    "add prompt: Übersetzer",
  ]);
  assert.equal(git(root, "status", "--porcelain").trim(), "");
  await rm(root, { recursive: true, force: true });
});

test("5 parallele create-Aufrufe -> 5 verschiedene IDs", async () => {
  const { root, dir } = await gitRepo();
  const s = new PromptStore({ dir, gitEnabled: true });
  await s.init();
  const res = await Promise.all(Array.from({ length: 5 }, (_, i) => s.create({ title: "Gleich", content: `Text ${i}` })));
  assert.equal(new Set(res.map((r) => r.id)).size, 5);
  assert.equal((await s.list()).length, 5);
  assert.equal(git(root, "log", "--format=%s").trim().split("\n").length, 5);
  await rm(root, { recursive: true, force: true });
});

test("Git-Push gegen lokales Bare-Repo", async () => {
  const base = await tmp();
  const bare = path.join(base, "remote.git");
  git(base, "init", "-q", "--bare", "-b", "main", bare);
  const seed = path.join(base, "seed");
  git(base, "clone", "-q", bare, seed);
  git(seed, "config", "user.name", "Test");
  git(seed, "config", "user.email", "t@example.com");
  git(seed, "config", "commit.gpgsign", "false");
  await mkdir(path.join(seed, "prompts"));
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: seed });
  git(seed, "push", "-q", "origin", "HEAD:main");

  const work = path.join(base, "work");
  git(base, "clone", "-q", bare, work);
  git(work, "config", "user.name", "Test");
  git(work, "config", "user.email", "t@example.com");
  git(work, "config", "commit.gpgsign", "false");
  const s = new PromptStore({ dir: path.join(work, "prompts"), gitEnabled: true, gitPush: true });
  await s.init();
  const p = await s.create({ title: "Pushen", content: "x" });
  await s.update(p.id, { content: "y" });
  await s.delete(p.id);
  assert.deepEqual(git(bare, "log", "main", "--format=%s").trim().split("\n"), [
    "delete prompt: Pushen",
    "update prompt: Pushen",
    "add prompt: Pushen",
    "init",
  ]);

  // init mit Pull: ein anderer Klon pusht, work holt es beim Start
  git(seed, "pull", "-q", "origin", "main");
  await mkdir(path.join(seed, "prompts"), { recursive: true });
  const other = new PromptStore({ dir: path.join(seed, "prompts"), gitEnabled: true, gitPush: true });
  await other.init();
  await other.create({ title: "Von woanders", content: "z" });
  await s.init();
  assert.equal((await s.list()).length, 1);
  await rm(base, { recursive: true, force: true });
});

test("Git-Fehler lassen den Request nicht scheitern", async () => {
  const dir = await tmp(); // kein Git-Repo
  const s = new PromptStore({ dir, gitEnabled: true, gitPush: true });
  await s.init();
  const p = await s.create({ title: "Ohne Git", content: "x" });
  assert.equal((await s.get(p.id))?.content, "x");
  await rm(dir, { recursive: true, force: true });
});

test("End-to-End: REST + MCP mit echtem SDK-Client, 401 ohne Token", async () => {
  const dir = await tmp();
  const token = "test-token-0123456789abcdef";
  const store = new PromptStore({ dir, gitEnabled: false });
  await store.init();
  const tokens = new TokenStore(path.join(dir, "..", `tokens-${path.basename(dir)}.json`));
  await tokens.init();
  const server = createApp(store, { legacyToken: token, tokens, sessionSecret: "s".repeat(40) }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/api/prompts`)).status, 401);
    assert.equal((await fetch(`${base}/api/prompts`, { headers: { Authorization: "Bearer falsch" } })).status, 401);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/mcp`, { method: "GET", headers: { Authorization: `Bearer ${token}` } })).status, 405);
    assert.equal((await fetch(`${base}/mcp`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } })).status, 405);

    const h = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    assert.equal((await fetch(`${base}/api/prompts`, { method: "POST", headers: h, body: JSON.stringify({ title: "x" }) })).status, 400);
    const created = await fetch(`${base}/api/prompts`, { method: "POST", headers: h, body: JSON.stringify({ title: "REST Test", content: "c", tags: ["r"] }) });
    assert.equal(created.status, 201);
    assert.equal((await fetch(`${base}/api/prompts/nix`, { headers: h })).status, 404);
    assert.equal((await fetch(`${base}/api/prompts/rest-test`, { method: "PUT", headers: h, body: JSON.stringify({ content: "d" }) })).status, 200);
    assert.equal((await fetch(`${base}/api/prompts?q=d&tags=r`, { headers: h }).then((r) => r.json()) as unknown[]).length, 1);
    assert.equal((await fetch(`${base}/api/tags`, { headers: h }).then((r) => r.json()) as unknown[]).length, 1);
    assert.equal((await fetch(`${base}/api/prompts/rest-test`, { method: "DELETE", headers: h })).status, 204);
    assert.equal((await fetch(`${base}/api/prompts/rest-test`, { method: "DELETE", headers: h })).status, 404);
    assert.equal((await fetch(`${base}/api/prompts/..%2Fx`, { headers: h })).status, 404);

    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ["delete_prompt", "get_prompt", "list_tags", "save_prompt", "search_prompts", "update_prompt"]);

    const parse = (r: unknown) => JSON.parse(((r as { content: { text: string }[] }).content[0]).text);
    const saved = parse(await client.callTool({ name: "save_prompt", arguments: { title: "MCP Prompt", content: "Hallo Welt", tags: ["Mcp", "demo"] } }));
    assert.equal(saved.id, "mcp-prompt");
    const found = parse(await client.callTool({ name: "search_prompts", arguments: { query: "hallo", tags: ["demo"] } }));
    assert.equal(found.length, 1);
    assert.equal("content" in found[0], false);
    const got = parse(await client.callTool({ name: "get_prompt", arguments: { id: "mcp-prompt" } }));
    assert.equal(got.content, "Hallo Welt");
    const tags = parse(await client.callTool({ name: "list_tags", arguments: {} }));
    assert.deepEqual(tags, [{ tag: "demo", count: 1 }, { tag: "mcp", count: 1 }]);
    const missing = await client.callTool({ name: "get_prompt", arguments: { id: "nix" } });
    assert.equal(missing.isError, true);
    const upd = parse(await client.callTool({ name: "update_prompt", arguments: { id: "mcp-prompt", content: "Neu" } }));
    assert.equal(upd.content, "Neu");
    const del = await client.callTool({ name: "delete_prompt", arguments: { id: "mcp-prompt" } });
    assert.notEqual(del.isError, true);
    assert.equal((await client.callTool({ name: "delete_prompt", arguments: { id: "mcp-prompt" } })).isError, true);
    await client.close();
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
