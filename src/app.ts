import express, { type NextFunction, type Request, type Response } from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PromptStore } from "./store.js";
import { mcpHandler, methodNotAllowed } from "./mcp.js";
import { createAuth, entraRouter, type EntraConfig, type SessionUser, type TokenStore } from "./auth.js";

export interface AppOptions {
  legacyToken?: string;
  entra?: EntraConfig;
  tokens: TokenStore;
  sessionSecret: string;
}

export function createApp(store: PromptStore, opts: AppOptions) {
  const app = express();
  const auth = createAuth({ legacyToken: opts.legacyToken, tokens: opts.tokens, sessionSecret: opts.sessionSecret });

  app.set("trust proxy", true);
  app.use(express.json({ limit: "2mb" }));
  app.get("/healthz", (_req, res) => void res.json({ ok: true }));

  app.get("/auth/config", (_req, res) => void res.json({ entra: !!opts.entra }));
  if (opts.entra) app.use("/auth", entraRouter(opts.entra, opts.sessionSecret));

  app.post("/mcp", auth.mcp, mcpHandler(store));
  app.get("/mcp", auth.mcp, methodNotAllowed);
  app.delete("/mcp", auth.mcp, methodNotAllowed);

  const api = express.Router();
  api.use(auth.api);

  api.get("/me", (_req, res) => {
    const u = res.locals.user as SessionUser | undefined;
    res.json({ via: res.locals.via, user: u ? { name: u.name, email: u.email } : null });
  });

  api.get("/tokens", auth.sessionOnly, (_req, res) => {
    res.json(opts.tokens.list((res.locals.user as SessionUser).email));
  });
  api.post("/tokens", auth.sessionOnly, async (req, res) => {
    const { name, days } = req.body ?? {};
    const n = typeof name === "string" ? name.trim() : "";
    const d = days === undefined || days === null ? 90 : Number(days);
    if (!n || n.length > 80) return void res.status(400).json({ error: "name (1–80 Zeichen) ist erforderlich" });
    if (!Number.isInteger(d) || d < 0 || d > 365) return void res.status(400).json({ error: "days muss 0 (unbegrenzt) bis 365 sein" });
    const { token, meta } = await opts.tokens.create((res.locals.user as SessionUser).email, n, d);
    res.status(201).json({ token, ...meta });
  });
  api.delete("/tokens/:id", auth.sessionOnly, async (req, res) => {
    if (!(await opts.tokens.revoke(String(req.params.id), (res.locals.user as SessionUser).email))) {
      return void res.status(404).json({ error: "Nicht gefunden" });
    }
    res.status(204).end();
  });

  api.get("/prompts", async (req, res) => {
    const tags = typeof req.query.tags === "string" ? req.query.tags.split(",") : [];
    const query = typeof req.query.q === "string" ? req.query.q : undefined;
    res.json(await store.list({ tags, query }));
  });
  api.get("/tags", async (_req, res) => void res.json(await store.tags()));
  api.get("/prompts/:id", async (req, res) => {
    const p = await store.get(String(req.params.id));
    if (!p) return void res.status(404).json({ error: "Nicht gefunden" });
    res.json(p);
  });
  api.post("/prompts", async (req, res) => {
    const { title, content, tags, description } = req.body ?? {};
    if (typeof title !== "string" || !title.trim() || typeof content !== "string" || !content) {
      return void res.status(400).json({ error: "title und content sind erforderlich" });
    }
    const p = await store.create({
      title,
      content,
      tags: Array.isArray(tags) ? tags : [],
      description: typeof description === "string" ? description : undefined,
    });
    res.status(201).json(p);
  });
  api.put("/prompts/:id", async (req, res) => {
    const { title, content, tags, description } = req.body ?? {};
    const p = await store.update(String(req.params.id), {
      title: typeof title === "string" ? title : undefined,
      content: typeof content === "string" ? content : undefined,
      tags: Array.isArray(tags) ? tags : undefined,
      description: typeof description === "string" ? description : undefined,
    });
    if (!p) return void res.status(404).json({ error: "Nicht gefunden" });
    res.json(p);
  });
  api.delete("/prompts/:id", async (req, res) => {
    if (!(await store.delete(String(req.params.id)))) return void res.status(404).json({ error: "Nicht gefunden" });
    res.status(204).end();
  });
  app.use("/api", api);

  const pub = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
  app.use(express.static(pub));

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    res.status(500).json({ error: "Interner Fehler" });
  });
  return app;
}
