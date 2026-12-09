import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import express from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";

/* ---------- Hilfsfunktionen ---------- */

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const sha256 = (s: string) => createHash("sha256").update(s).digest();

export function safeEqual(a: string, b: string): boolean {
  const x = sha256(a);
  const y = sha256(b);
  return timingSafeEqual(x, y);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function sign(payload: object, secret: string): string {
  const body = b64u(JSON.stringify(payload));
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

function unsign<T>(value: string | undefined, secret: string): T | null {
  if (!value) return null;
  const i = value.lastIndexOf(".");
  if (i < 1) return null;
  const body = value.slice(0, i);
  const mac = createHmac("sha256", secret).update(body).digest("base64url");
  if (!safeEqual(mac, value.slice(i + 1))) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

function cookie(name: string, value: string, o: { maxAge: number; secure: boolean; path?: string }): string {
  return `${name}=${value}; Path=${o.path ?? "/"}; HttpOnly; SameSite=Lax; Max-Age=${o.maxAge}${o.secure ? "; Secure" : ""}`;
}

export async function loadSessionSecret(dataDir: string, fromEnv?: string): Promise<string> {
  if (fromEnv && fromEnv.length >= 32) return fromEnv;
  const f = path.join(dataDir, "session-secret");
  try {
    const s = (await fs.readFile(f, "utf8")).trim();
    if (s.length >= 32) return s;
  } catch {
    /* neu erzeugen */
  }
  const s = randomBytes(48).toString("base64url");
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(f, s + "\n", { mode: 0o600 });
  return s;
}

/* ---------- API-Tokens ---------- */

export interface ApiToken {
  id: string;
  name: string;
  hash: string;
  prefix: string;
  owner: string;
  created: string;
  expires?: string;
  lastUsed?: string;
}
export type PublicToken = Omit<ApiToken, "hash">;
const pub = ({ hash: _h, ...t }: ApiToken): PublicToken => t;

export class TokenStore {
  private tokens: ApiToken[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private file: string) {}

  async init(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8"));
      if (Array.isArray(parsed)) this.tokens = parsed;
    } catch {
      this.tokens = [];
    }
  }

  private persist(): Promise<void> {
    const p = this.queue.then(async () => {
      const tmp = `${this.file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.tokens, null, 2), { mode: 0o600 });
      await fs.rename(tmp, this.file);
    });
    this.queue = p.catch(() => undefined);
    return p;
  }

  list(owner: string): PublicToken[] {
    return this.tokens.filter((t) => t.owner === owner).map(pub);
  }

  async create(owner: string, name: string, days: number): Promise<{ token: string; meta: PublicToken }> {
    const token = `pvt_${randomBytes(32).toString("base64url")}`;
    const now = new Date();
    const rec: ApiToken = {
      id: randomBytes(6).toString("hex"),
      name,
      hash: sha256(token).toString("hex"),
      prefix: token.slice(0, 8),
      owner,
      created: now.toISOString(),
      ...(days > 0 ? { expires: new Date(now.getTime() + days * 86_400_000).toISOString() } : {}),
    };
    this.tokens.push(rec);
    await this.persist();
    return { token, meta: pub(rec) };
  }

  async revoke(id: string, owner: string): Promise<boolean> {
    const before = this.tokens.length;
    this.tokens = this.tokens.filter((t) => !(t.id === id && t.owner === owner));
    if (this.tokens.length === before) return false;
    await this.persist();
    return true;
  }

  /** Prüft ein Klartext-Token; liefert den Eintrag oder null (unbekannt/abgelaufen). */
  verify(token: string): ApiToken | null {
    if (!token.startsWith("pvt_")) return null;
    const h = sha256(token).toString("hex");
    const rec = this.tokens.find((t) => safeEqual(t.hash, h));
    if (!rec) return null;
    if (rec.expires && Date.parse(rec.expires) < Date.now()) return null;
    const last = rec.lastUsed ? Date.parse(rec.lastUsed) : 0;
    if (Date.now() - last > 10 * 60_000) {
      rec.lastUsed = new Date().toISOString();
      void this.persist().catch((e) => console.error("Token-Datei nicht schreibbar:", e));
    }
    return rec;
  }
}

/* ---------- Entra ID (OIDC) ---------- */

export interface EntraConfig {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  /** Fehlt sie, wird die Adresse aus der Anfrage abgeleitet (hinter Proxy: X-Forwarded-*). */
  publicUrl?: string;
  /** Optionale Zusatzliste (UPN/E-Mail oder Objekt-ID). */
  allowedUsers: string[];
  /** App-Rolle, die im ID-Token (Claim "roles") stehen muss; Pflege in Entra unter "Benutzer und Gruppen". */
  requiredRole?: string;
  /** Rolle für Administratoren (Einstellungen). */
  adminRole?: string;
  /** Administratoren per UPN/E-Mail oder Objekt-ID. */
  adminUsers?: string[];
  authority?: string; // nur für Tests überschreibbar
}

/** Hooks, über die der Login persistente Änderungen anstößt (z. B. ersten Administrator merken). */
export interface LoginHooks {
  addAdmin?: (id: string) => Promise<void>;
}

export interface SessionUser {
  sub: string;
  name: string;
  email: string;
  admin: boolean;
}

const SESSION_SECONDS = 8 * 3600;

export function entraRouter(cfg: EntraConfig, secret: string, hooks: LoginHooks = {}) {
  const authority = (cfg.authority ?? `https://login.microsoftonline.com/${cfg.tenantId}`).replace(/\/$/, "");
  const origin = (req: Request) => (cfg.publicUrl ?? `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
  const redirectUri = (req: Request) => `${origin(req)}/auth/callback`;
  const isSecure = (req: Request) => origin(req).startsWith("https://");
  const norm = (a?: string[]) => new Set((a ?? []).map((u) => u.trim().toLowerCase()).filter(Boolean));
  const allowed = norm(cfg.allowedUsers);
  const admins = norm(cfg.adminUsers);
  const jwks = createRemoteJWKSet(new URL(`${authority}/discovery/v2.0/keys`));
  const router = express.Router();

  router.get("/login", (req, res) => {
    const secure = isSecure(req);
    const state = randomBytes(16).toString("base64url");
    const nonce = randomBytes(16).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    res.append(
      "Set-Cookie",
      cookie("pv_oidc", sign({ state, nonce, verifier, exp: Date.now() + 600_000 }, secret), { maxAge: 600, secure, path: "/auth" }),
    );
    const q = new URLSearchParams({
      client_id: cfg.clientId,
      response_type: "code",
      redirect_uri: redirectUri(req),
      response_mode: "query",
      scope: "openid profile email",
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    res.redirect(`${authority}/oauth2/v2.0/authorize?${q}`);
  });

  router.get("/callback", async (req, res) => {
    const secure = isSecure(req);
    const clear = cookie("pv_oidc", "", { maxAge: 0, secure, path: "/auth" });
    const fail = (code: number, msg: string) => {
      res.append("Set-Cookie", clear);
      res.status(code).type("text/plain").send(msg);
    };
    const saved = unsign<{ state: string; nonce: string; verifier: string; exp: number }>(
      parseCookies(req.headers.cookie).pv_oidc,
      secret,
    );
    if (!saved || saved.exp < Date.now()) return fail(400, "Anmeldung abgelaufen oder ungültig. Bitte erneut starten.");
    if (typeof req.query.error === "string") return fail(401, `Anmeldung abgebrochen: ${req.query.error_description ?? req.query.error}`);
    if (typeof req.query.state !== "string" || !safeEqual(req.query.state, saved.state)) return fail(400, "Ungültiger state.");
    if (typeof req.query.code !== "string") return fail(400, "Code fehlt.");
    try {
      const tr = await fetch(`${authority}/oauth2/v2.0/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          grant_type: "authorization_code",
          code: req.query.code,
          redirect_uri: redirectUri(req),
          code_verifier: saved.verifier,
          scope: "openid profile email",
        }),
      });
      const tj = (await tr.json()) as { id_token?: string; error_description?: string };
      if (!tr.ok || !tj.id_token) return fail(401, "Token-Abruf bei Entra fehlgeschlagen.");
      const { payload } = await jwtVerify(tj.id_token, jwks, { issuer: `${authority}/v2.0`, audience: cfg.clientId });
      if (typeof payload.nonce !== "string" || !safeEqual(payload.nonce, saved.nonce)) return fail(401, "Ungültige nonce.");
      if (payload.tid !== cfg.tenantId) return fail(403, "Falscher Mandant.");
      const email = String(payload.preferred_username ?? payload.email ?? payload.upn ?? "").toLowerCase();
      const oid = String(payload.oid ?? payload.sub ?? "").toLowerCase();
      const roles = Array.isArray(payload.roles) ? payload.roles.map(String) : [];
      const byRole = !!cfg.requiredRole && roles.includes(cfg.requiredRole);
      const adminRole = !!cfg.adminRole && roles.includes(cfg.adminRole);
      const byList = allowed.has(email) || allowed.has(oid);
      let admin = adminRole || admins.has(email) || admins.has(oid);
      if (!email || !(byRole || byList || admin)) {
        console.warn(`Anmeldung abgelehnt (weder Rolle ${cfg.requiredRole ?? "-"} noch Liste): ${email || oid}`);
        return fail(403, "Dein Konto ist für diesen Dienst nicht freigegeben.");
      }
      // Ist noch gar kein Administrator festgelegt, wird der erste berechtigte Benutzer einer (siehe README).
      if (!admin && !cfg.adminRole && admins.size === 0) {
        admin = true;
        console.warn(`Noch kein Administrator festgelegt: ${email} wird als Administrator gemerkt.`);
        await hooks.addAdmin?.(email).catch((e) => console.error("Administrator konnte nicht gespeichert werden:", e));
        admins.add(email);
      }
      const user: SessionUser = { sub: oid, name: String(payload.name ?? email), email, admin };
      res.append("Set-Cookie", clear);
      res.append(
        "Set-Cookie",
        cookie("pv_session", sign({ ...user, exp: Date.now() + SESSION_SECONDS * 1000 }, secret), { maxAge: SESSION_SECONDS, secure }),
      );
      res.redirect("/");
    } catch (e) {
      console.error("Entra-Anmeldung fehlgeschlagen:", (e as Error).message);
      fail(401, "Anmeldung fehlgeschlagen.");
    }
  });

  router.post("/logout", (req, res) => {
    if (req.headers["x-requested-with"] !== "prompt-vault") return void res.status(403).json({ error: "Verboten" });
    res.append("Set-Cookie", cookie("pv_session", "", { maxAge: 0, secure: isSecure(req) }));
    res.status(204).end();
  });

  return router;
}

/* ---------- Middleware ---------- */

export interface AuthDeps {
  /** Wird bei jeder Anfrage gelesen, damit Änderungen ohne Neustart wirken. */
  legacyToken: () => string | undefined;
  tokens: TokenStore;
  sessionSecret: string;
}

export function bearerOf(req: Request): string | null {
  const h = req.headers.authorization ?? "";
  return h.startsWith("Bearer ") ? h.slice(7) : null;
}

export function sessionOf(req: Request, secret: string): SessionUser | null {
  const s = unsign<SessionUser & { exp: number }>(parseCookies(req.headers.cookie).pv_session, secret);
  if (!s || s.exp < Date.now()) return null;
  return { sub: s.sub, name: s.name, email: s.email, admin: s.admin === true };
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function createAuth(d: AuthDeps) {
  const bearerOk = (bt: string): { via: "token"; owner?: string; legacy?: boolean } | null => {
    const legacy = d.legacyToken();
    if (legacy && safeEqual(bt, legacy)) return { via: "token", legacy: true };
    const rec = d.tokens.verify(bt);
    return rec ? { via: "token", owner: rec.owner } : null;
  };
  const deny = (res: Response) => res.status(401).json({ error: "Nicht autorisiert" });

  /** MCP: nur Bearer-Token. */
  const mcp = (req: Request, res: Response, next: NextFunction) => {
    const bt = bearerOf(req);
    if (bt && bearerOk(bt)) return next();
    deny(res);
  };

  /** REST: Bearer-Token oder Session-Cookie (mit CSRF-Header bei Schreibzugriffen). */
  const api = (req: Request, res: Response, next: NextFunction) => {
    const bt = bearerOf(req);
    if (bt) {
      const ok = bearerOk(bt);
      if (!ok) return deny(res);
      res.locals.via = "token";
      res.locals.legacyAdmin = !!ok.legacy; // fester Notfall-Token darf die Einstellungen verwalten
      return next();
    }
    const u = sessionOf(req, d.sessionSecret);
    if (!u) return deny(res);
    if (MUTATING.has(req.method) && req.headers["x-requested-with"] !== "prompt-vault") {
      return void res.status(403).json({ error: "Verboten" });
    }
    res.locals.user = u;
    res.locals.via = "session";
    next();
  };

  /** Token-Verwaltung: nur mit Session (ein Token kann keine Tokens erzeugen). */
  const sessionOnly = (_req: Request, res: Response, next: NextFunction) => {
    if (res.locals.via === "session") return next();
    res.status(403).json({ error: "Nur mit Anmeldung über Entra" });
  };

  /** Einstellungen: Administrator-Sitzung oder fester Notfall-Token. */
  const adminOnly = (_req: Request, res: Response, next: NextFunction) => {
    const u = res.locals.user as SessionUser | undefined;
    if (u?.admin || res.locals.legacyAdmin) return next();
    res.status(403).json({ error: "Nur für Administratoren" });
  };

  return { mcp, api, sessionOnly, adminOnly };
}
