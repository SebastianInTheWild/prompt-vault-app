import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { PromptStore } from "./store.js";
import { createApp } from "./app.js";
import { TokenStore } from "./auth.js";
import { SettingsStore, type Settings } from "./settings.js";
import { ConfigService } from "./config.js";
import { RepoManager } from "./repo.js";
import type { Endpoints } from "./entra-setup.js";

export interface KitOptions {
  /** Umgebungsvariablen; als Funktion, wenn die Basisadresse (Port) benötigt wird. */
  env?: Record<string, string> | ((base: string) => Record<string, string>);
  settings?: Settings;
  /** Bestehenden Speicher verwenden; sonst wird ein Ordner ohne Git angelegt. */
  store?: PromptStore;
  /** false = Speicher bleibt unkonfiguriert (Einrichtungsmodus). */
  prepareStore?: boolean;
  entraAuthority?: string;
  endpoints?: Endpoints;
  setupCode?: string;
  sessionSecret?: string;
}

export async function makeApp(o: KitOptions = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "pvk-"));
  const dataDir = path.join(dir, "data");
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env = typeof o.env === "function" ? o.env(base) : o.env ?? {};
  const sessionSecret = o.sessionSecret ?? "s".repeat(40);

  const settings = new SettingsStore(path.join(dataDir, "settings.json"), "test-key");
  await settings.load();
  if (o.settings) await settings.update((s) => Object.assign(s, o.settings));
  const config = new ConfigService(env, settings);
  const tokens = new TokenStore(path.join(dataDir, "tokens.json"));
  await tokens.init();
  const store = o.store ?? new PromptStore();
  if (!o.store && o.prepareStore !== false) store.configure({ dir: path.join(dir, "prompts"), gitEnabled: false, gitPush: false });
  const repo = new RepoManager(dataDir, store);
  const app = createApp({
    store, tokens, settings, config, repo, sessionSecret,
    setupCode: o.setupCode ?? "TEST-CODE-1234",
    endpoints: o.endpoints, entraAuthority: o.entraAuthority, allowLocalRepos: true, retryDelayMs: 0,
  });
  server.on("request", app);
  return {
    base, dir, dataDir, server, store, tokens, settings, config, repo, sessionSecret,
    close: async () => { server.close(); await rm(dir, { recursive: true, force: true }); },
  };
}
