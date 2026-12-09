import express, { type NextFunction, type Request, type Response } from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NotReadyError, type PromptStore } from "./store.js";
import { mcpHandler, methodNotAllowed } from "./mcp.js";
import { createAuth, entraRouter, type EntraConfig, type SessionUser, type TokenStore } from "./auth.js";
import type { ConfigService } from "./config.js";
import type { SettingsStore } from "./settings.js";
import type { RepoManager } from "./repo.js";
import type { Endpoints } from "./entra-setup.js";
import { HttpError, saveAccessSettings, saveEntraManual, saveRepoSettings, type OpsDeps } from "./ops.js";
import { setupRouter } from "./setup.js";

export interface AppDeps {
  store: PromptStore;
  tokens: TokenStore;
  settings: SettingsStore;
  config: ConfigService;
  repo: RepoManager;
  sessionSecret: string;
  /** Einrichtungscode für den Einrichtungsmodus (wird beim Start ins Log geschrieben). */
  setupCode: string;
  // --- nur für Tests ---
  endpoints?: Endpoints;
  fetchFn?: typeof fetch;
  entraAuthority?: string;
  allowLocalRepos?: boolean;
  retryDelayMs?: number;
}

export function createApp(d: AppDeps) {
  const app = express();
  const auth = createAuth({ legacyToken: () => d.config.get().legacyToken, tokens: d.tokens, sessionSecret: d.sessionSecret });
  const ops: OpsDeps = { config: d.config, settings: d.settings, repo: d.repo, allowLocalRepos: d.allowLocalRepos };

  app.set("trust proxy", true);
  app.use(express.json({ limit: "2mb" }));
  app.get("/healthz", (_req, res) => void res.json({ ok: true }));

  /* ---- Anmeldung: Router wird bei geänderter Konfiguration neu aufgebaut ---- */
  const entraCfg = (): EntraConfig | undefined => {
    const c = d.config.get();
    if (!c.entra) return undefined;
    return {
      ...c.entra,
      publicUrl: c.publicUrl,
      allowedUsers: c.allowedUsers,
      requiredRole: c.requiredRole,
      adminRole: c.adminRole,
      adminUsers: c.adminUsers,
      authority: d.entraAuthority,
    };
  };
  let cached: { key: string; router: express.Router } | undefined;
  const currentEntra = () => {
    const cfg = entraCfg();
    if (!cfg) return undefined;
    const key = JSON.stringify(cfg);
    if (cached?.key !== key) {
      cached = {
        key,
        router: entraRouter(cfg, d.sessionSecret, {
          addAdmin: (id) => d.settings.update((s) => { s.adminUsers = [...new Set([...(s.adminUsers ?? []), id.toLowerCase()])]; }),
        }),
      };
    }
    return cached.router;
  };
  app.get("/auth/config", (_req, res) => void res.json({ entra: !!d.config.get().entra, setup: d.config.needsSetup() }));
  app.use("/auth", (req, res, next) => {
    const r = currentEntra();
    if (!r) return next();
    r(req, res, next);
  });

  /* ---- Einrichtungsmodus ---- */
  app.use("/setup", setupRouter({ ...ops, store: d.store, needsSetup: () => d.config.needsSetup(), code: d.setupCode, endpoints: d.endpoints, fetchFn: d.fetchFn, retryDelayMs: d.retryDelayMs }));

  /* ---- MCP ---- */
  app.post("/mcp", auth.mcp, mcpHandler(d.store));
  app.get("/mcp", auth.mcp, methodNotAllowed);
  app.delete("/mcp", auth.mcp, methodNotAllowed);

  /* ---- REST ---- */
  const api = express.Router();
  api.use(auth.api);

  api.get("/me", (_req, res) => {
    const u = res.locals.user as SessionUser | undefined;
    res.json({
      via: res.locals.via,
      user: u ? { name: u.name, email: u.email, admin: u.admin } : null,
      admin: !!(u?.admin || res.locals.legacyAdmin),
      repoReady: d.store.isReady(),
    });
  });

  api.get("/tokens", auth.sessionOnly, (_req, res) => {
    res.json(d.tokens.list((res.locals.user as SessionUser).email));
  });
  api.post("/tokens", auth.sessionOnly, async (req, res) => {
    const { name, days } = req.body ?? {};
    const n = typeof name === "string" ? name.trim() : "";
    const dd = days === undefined || days === null ? 90 : Number(days);
    if (!n || n.length > 80) return void res.status(400).json({ error: "name (1–80 Zeichen) ist erforderlich" });
    if (!Number.isInteger(dd) || dd < 0 || dd > 365) return void res.status(400).json({ error: "days muss 0 (unbegrenzt) bis 365 sein" });
    const { token, meta } = await d.tokens.create((res.locals.user as SessionUser).email, n, dd);
    res.status(201).json({ token, ...meta });
  });
  api.delete("/tokens/:id", auth.sessionOnly, async (req, res) => {
    if (!(await d.tokens.revoke(String(req.params.id), (res.locals.user as SessionUser).email))) {
      return void res.status(404).json({ error: "Nicht gefunden" });
    }
    res.status(204).end();
  });

  /* ---- Einstellungen (nur Administratoren) ---- */
  const settingsApi = express.Router();
  settingsApi.use(auth.adminOnly);
  const view = () => {
    const c = d.config.get();
    return {
      publicUrl: c.publicUrl ?? "",
      entra: {
        configured: !!c.entra,
        tenantId: c.entra?.tenantId ?? "",
        clientId: c.entra?.clientId ?? "",
        hasSecret: !!c.entra?.clientSecret,
        requiredRole: c.requiredRole ?? "",
        adminRole: c.adminRole ?? "",
      },
      allowedUsers: c.allowedUsers,
      adminUsers: c.adminUsers,
      repo: {
        url: c.repo?.url ?? "",
        hasToken: !!c.repo?.token,
        userName: c.repo?.userName ?? "",
        userEmail: c.repo?.userEmail ?? "",
        ready: d.store.isReady(),
      },
      emergencyToken: !!c.legacyToken,
      sources: c.sources,
    };
  };
  settingsApi.get("/", (_req, res) => void res.json(view()));
  settingsApi.put("/access", async (req, res) => { await saveAccessSettings(ops, req.body ?? {}); res.json(view()); });
  settingsApi.put("/repo", async (req, res) => { await saveRepoSettings(ops, req.body ?? {}); res.json(view()); });
  settingsApi.put("/entra", async (req, res) => { await saveEntraManual(ops, req.body ?? {}); res.json(view()); });
  api.use("/settings", settingsApi);

  api.get("/prompts", async (req, res) => {
    const tags = typeof req.query.tags === "string" ? req.query.tags.split(",") : [];
    const query = typeof req.query.q === "string" ? req.query.q : undefined;
    res.json(await d.store.list({ tags, query }));
  });
  api.get("/tags", async (_req, res) => void res.json(await d.store.tags()));
  api.get("/prompts/:id", async (req, res) => {
    const p = await d.store.get(String(req.params.id));
    if (!p) return void res.status(404).json({ error: "Nicht gefunden" });
    res.json(p);
  });
  api.post("/prompts", async (req, res) => {
    const { title, content, tags, description } = req.body ?? {};
    if (typeof title !== "string" || !title.trim() || typeof content !== "string" || !content) {
      return void res.status(400).json({ error: "title und content sind erforderlich" });
    }
    const p = await d.store.create({
      title,
      content,
      tags: Array.isArray(tags) ? tags : [],
      description: typeof description === "string" ? description : undefined,
    });
    res.status(201).json(p);
  });
  api.put("/prompts/:id", async (req, res) => {
    const { title, content, tags, description } = req.body ?? {};
    const p = await d.store.update(String(req.params.id), {
      title: typeof title === "string" ? title : undefined,
      content: typeof content === "string" ? content : undefined,
      tags: Array.isArray(tags) ? tags : undefined,
      description: typeof description === "string" ? description : undefined,
    });
    if (!p) return void res.status(404).json({ error: "Nicht gefunden" });
    res.json(p);
  });
  api.delete("/prompts/:id", async (req, res) => {
    if (!(await d.store.delete(String(req.params.id)))) return void res.status(404).json({ error: "Nicht gefunden" });
    res.status(204).end();
  });
  app.use("/api", api);

  const pub = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
  app.use(express.static(pub));

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message });
    if (err instanceof NotReadyError) return void res.status(409).json({ error: err.message });
    if ((err as { type?: string }).type === "entity.parse.failed") return void res.status(400).json({ error: "Ungültiges JSON" });
    console.error(err);
    res.status(500).json({ error: "Interner Fehler" });
  });
  return app;
}
