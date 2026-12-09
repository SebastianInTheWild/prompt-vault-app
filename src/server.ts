import { PromptStore } from "./store.js";
import { createApp } from "./app.js";

const token = process.env.AUTH_TOKEN ?? "";
if (token.length < 16) {
  console.error("AUTH_TOKEN fehlt oder ist kürzer als 16 Zeichen.");
  process.exit(1);
}
const port = Number(process.env.PORT ?? 3000);
const store = new PromptStore({
  dir: process.env.PROMPTS_DIR ?? "./prompts",
  gitEnabled: (process.env.GIT_ENABLED ?? "true") === "true",
  gitPush: process.env.GIT_PUSH === "true",
});
await store.init();
createApp(store, token).listen(port, () => console.log(`Prompt Vault läuft auf Port ${port}`));
