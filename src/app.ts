import express, { type NextFunction, type Request, type Response } from "express";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PromptStore } from "./store.js";
import { mcpHandler, methodNotAllowed } from "./mcp.js";

export function createApp(store: PromptStore, token: string) {
  const app = express();
  const expected = Buffer.from(token);

  const auth = (req: Request, res: Response, next: NextFunction) => {
    const h = req.headers.authorization ?? "";
    const given = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
    if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
    res.status(401).json({ error: "Nicht autorisiert" });
  };

  app.use(express.json({ limit: "2mb" }));
  app.get("/healthz", (_req, res) => void res.json({ ok: true }));

  app.post("/mcp", auth, mcpHandler(store));
  app.get("/mcp", auth, methodNotAllowed);
  app.delete("/mcp", auth, methodNotAllowed);

  const api = express.Router();
  api.use(auth);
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
