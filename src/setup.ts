import express, { type Request } from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { safeEqual } from "./auth.js";
import { type Endpoints, defaultEndpoints, startDeviceCode, pollDeviceCode, provisionApp } from "./entra-setup.js";
import { HttpError, type OpsDeps, saveAccessSettings, saveEntraManual, saveProvisioned, saveRepoSettings, validatePublicUrl } from "./ops.js";
import type { PromptStore } from "./store.js";

export function newSetupCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // ohne leicht verwechselbare Zeichen
  return Array.from(randomBytes(16), (b) => alphabet[b % alphabet.length]).join("").replace(/(.{4})(?=.)/g, "$1-");
}

export interface SetupDeps extends OpsDeps {
  store: PromptStore;
  needsSetup: () => boolean;
  code: string;
  endpoints?: Endpoints;
  fetchFn?: typeof fetch;
  retryDelayMs?: number;
}

interface DeviceSession {
  deviceCode: string;
  publicUrl: string;
  expiresAt: number;
  running: boolean;
}

/**
 * Einrichtungsmodus: nur erreichbar, solange noch keine Anmeldung konfiguriert ist, und nur mit dem
 * Setup-Code aus dem Container-Log. Danach schließt er sich selbst.
 */
export function setupRouter(d: SetupDeps) {
  const router = express.Router();
  const sessions = new Map<string, DeviceSession>();
  let failures = 0;
  let lockedUntil = 0;

  router.use((req, res, next) => {
    if (!d.needsSetup()) return void res.status(404).json({ error: "Nicht gefunden" });
    if (Date.now() < lockedUntil) return void res.status(429).json({ error: "Zu viele Fehlversuche, bitte später erneut versuchen." });
    const given = String(req.headers["x-setup-code"] ?? "").trim().toUpperCase();
    if (!given || !safeEqual(given, d.code.toUpperCase())) {
      if (++failures >= 8) { lockedUntil = Date.now() + 60_000; failures = 0; }
      return void res.status(403).json({ error: "Setup-Code ungültig. Er steht im Log des Containers." });
    }
    failures = 0;
    next();
  });

  const guess = (req: Request) => `${req.protocol}://${req.get("host")}`;

  router.get("/state", (req, res) => {
    const c = d.config.get();
    res.json({ setup: true, publicUrlGuess: c.publicUrl ?? guess(req), repoConfigured: !!c.repo, repoReady: d.store.isReady(), repoUrl: c.repo?.url ?? "" });
  });

  router.post("/repo", async (req, res) => {
    await saveRepoSettings(d, req.body ?? {});
    res.json({ ok: true, ready: d.store.isReady() });
  });

  router.post("/entra/manual", async (req, res) => {
    const b = req.body ?? {};
    await saveEntraManual(d, b);
    if (b.requiredRole !== undefined || b.allowedUsers !== undefined || b.adminUsers !== undefined || b.adminRole !== undefined) {
      await saveAccessSettings(d, b);
    }
    res.json({ ok: true });
  });

  router.post("/entra/device/start", async (req, res) => {
    const publicUrl = validatePublicUrl(String(req.body?.publicUrl ?? d.config.get().publicUrl ?? guess(req)));
    const dev = await startDeviceCode(d.endpoints ?? defaultEndpoints, d.fetchFn).catch((e: Error) => { throw new HttpError(502, e.message); });
    const id = randomUUID();
    sessions.set(id, { deviceCode: dev.deviceCode, publicUrl, expiresAt: Date.now() + dev.expiresIn * 1000, running: false });
    res.json({ sessionId: id, userCode: dev.userCode, verificationUri: dev.verificationUri, expiresIn: dev.expiresIn, interval: dev.interval, publicUrl });
  });

  router.post("/entra/device/poll", async (req, res) => {
    const s = sessions.get(String(req.body?.sessionId ?? ""));
    if (!s || s.expiresAt < Date.now()) return void res.status(404).json({ status: "error", message: "Sitzung abgelaufen. Bitte neu starten." });
    if (s.running) return void res.json({ status: "pending" });
    const r = await pollDeviceCode(d.endpoints ?? defaultEndpoints, s.deviceCode, d.fetchFn);
    if (r.status === "pending") return void res.json({ status: "pending" });
    if (r.status === "error") { sessions.delete(String(req.body.sessionId)); return void res.json(r); }
    s.running = true;
    try {
      const out = await provisionApp(d.endpoints ?? defaultEndpoints, { accessToken: r.accessToken, publicUrl: s.publicUrl, retryDelayMs: d.retryDelayMs }, d.fetchFn);
      await saveProvisioned(d, out, s.publicUrl);
      sessions.delete(String(req.body.sessionId));
      res.json({ status: "done", adminUpn: out.adminUpn, createdApp: out.createdApp, secretExpires: out.secretExpires, publicUrl: s.publicUrl });
    } catch (e) {
      s.running = false;
      res.json({ status: "error", message: (e as Error).message.split("\n")[0] });
    }
  });

  return router;
}
