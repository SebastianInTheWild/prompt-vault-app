import path from "node:path";
import { PromptStore } from "./store.js";
import { createApp } from "./app.js";
import { TokenStore, loadSessionSecret, type EntraConfig } from "./auth.js";

const env = process.env;
const legacyToken = env.AUTH_TOKEN ?? "";
if (legacyToken && legacyToken.length < 16) {
  console.error("AUTH_TOKEN ist kürzer als 16 Zeichen.");
  process.exit(1);
}

let entra: EntraConfig | undefined;
if (env.ENTRA_TENANT_ID || env.ENTRA_CLIENT_ID || env.ENTRA_CLIENT_SECRET) {
  const missing = ["ENTRA_TENANT_ID", "ENTRA_CLIENT_ID", "ENTRA_CLIENT_SECRET", "PUBLIC_URL"].filter((k) => !env[k]);
  if (missing.length) {
    console.error(`Entra-Login unvollständig konfiguriert, es fehlt: ${missing.join(", ")}`);
    process.exit(1);
  }
  // Zugriff wird in Entra gepflegt (App-Rolle). Nicht gesetzt = Standardrolle; leer gesetzt = Rollenprüfung aus.
  const requiredRole = (env.REQUIRED_ROLE ?? "PromptVault.User").trim() || undefined;
  const allowedUsers = (env.ALLOWED_USERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!requiredRole && allowedUsers.length === 0) {
    console.error("Zugriff nicht geregelt: REQUIRED_ROLE (Standard PromptVault.User) oder ALLOWED_USERS setzen.");
    process.exit(1);
  }
  entra = {
    tenantId: env.ENTRA_TENANT_ID!,
    clientId: env.ENTRA_CLIENT_ID!,
    clientSecret: env.ENTRA_CLIENT_SECRET!,
    publicUrl: env.PUBLIC_URL!,
    allowedUsers,
    requiredRole,
    authority: env.ENTRA_AUTHORITY || undefined,
  };
}
if (!legacyToken && !entra) {
  console.error("Keine Authentifizierung konfiguriert: AUTH_TOKEN (min. 16 Zeichen) oder Entra-Variablen setzen.");
  process.exit(1);
}

const dataDir = env.DATA_DIR ?? "./data";
const tokens = new TokenStore(env.TOKENS_FILE ?? path.join(dataDir, "tokens.json"));
await tokens.init();
const sessionSecret = await loadSessionSecret(dataDir, env.SESSION_SECRET);

const port = Number(env.PORT ?? 3000);
const store = new PromptStore({
  dir: env.PROMPTS_DIR ?? "./prompts",
  gitEnabled: (env.GIT_ENABLED ?? "true") === "true",
  gitPush: env.GIT_PUSH === "true",
});
await store.init();
createApp(store, { legacyToken: legacyToken || undefined, entra, tokens, sessionSecret }).listen(port, () =>
  console.log(`Prompt Vault läuft auf Port ${port} (Login: ${entra ? "Entra" : "nur Token"}${legacyToken ? ", AUTH_TOKEN aktiv" : ""})`),
);
