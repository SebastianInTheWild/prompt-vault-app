import path from "node:path";
import { PromptStore } from "./store.js";
import { createApp } from "./app.js";
import { TokenStore, loadSessionSecret } from "./auth.js";
import { SettingsStore } from "./settings.js";
import { ConfigService } from "./config.js";
import { RepoManager } from "./repo.js";
import { newSetupCode } from "./setup.js";

const env = process.env;
if (env.AUTH_TOKEN && env.AUTH_TOKEN.length < 16) {
  console.error("AUTH_TOKEN ist kürzer als 16 Zeichen.");
  process.exit(1);
}

const dataDir = env.DATA_DIR ?? "./data";
const sessionSecret = await loadSessionSecret(dataDir, env.SESSION_SECRET);
const settings = new SettingsStore(path.join(dataDir, "settings.json"), env.SETTINGS_KEY || sessionSecret);
await settings.load();
const config = new ConfigService(env, settings);
const tokens = new TokenStore(env.TOKENS_FILE ?? path.join(dataDir, "tokens.json"));
await tokens.init();

const store = new PromptStore();
const repo = new RepoManager(dataDir, store);

// Speicher: entweder ein fester Ordner (Entwicklung) oder das konfigurierte Daten-Repo.
const c = config.get();
if (c.promptsDirOverride) {
  store.configure({
    dir: c.promptsDirOverride,
    gitEnabled: (env.GIT_ENABLED ?? "true") === "true",
    gitPush: env.GIT_PUSH === "true",
    token: c.repo?.token,
  });
  await store.init();
} else if (c.repo) {
  try {
    await repo.apply(c.repo);
  } catch (e) {
    console.error("Daten-Repo konnte nicht eingerichtet werden (Einstellungen prüfen):", (e as Error).message);
  }
}

const setupCode = env.SETUP_CODE || newSetupCode();
const app = createApp({ store, tokens, settings, config, repo, sessionSecret, setupCode });
const port = Number(env.PORT ?? 3000);
app.listen(port, () => {
  const now = config.get();
  console.log(`Prompt Vault läuft auf Port ${port} (Login: ${now.entra ? "Entra" : "nicht eingerichtet"}${now.legacyToken ? ", AUTH_TOKEN aktiv" : ""}; Daten-Repo: ${store.isReady() ? "bereit" : "nicht eingerichtet"})`);
  if (config.needsSetup()) {
    console.log("==================================================================");
    console.log(" EINRICHTUNGSMODUS: Öffne die Web-Oberfläche und gib diesen Code ein:");
    console.log(`   ${setupCode}`);
    console.log("==================================================================");
  }
});
