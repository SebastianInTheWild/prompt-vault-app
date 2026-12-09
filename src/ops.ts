import type { ConfigService } from "./config.js";
import type { SettingsStore } from "./settings.js";
import type { RepoManager } from "./repo.js";
import type { ProvisionResult } from "./entra-setup.js";
import { redact } from "./git.js";

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface OpsDeps {
  config: ConfigService;
  settings: SettingsStore;
  repo: RepoManager;
  /** Nur für Tests: lokale Pfade/file://-URLs als Daten-Repo zulassen. */
  allowLocalRepos?: boolean;
}

const str = (v: unknown, max = 500): string | undefined =>
  typeof v === "string" && v.trim().length <= max ? v.trim() : undefined;
const strList = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.length <= 200 && v.every((x) => typeof x === "string" && x.length <= 200)
    ? [...new Set((v as string[]).map((x) => x.trim()).filter(Boolean))]
    : undefined;

export function validateRepoUrl(url: string, allowLocal = false): string {
  if (!url || url.startsWith("-") || /[\s\0]/.test(url)) throw new HttpError(400, "Ungültige Repo-URL.");
  if (/^https?:\/\//i.test(url)) {
    try { new URL(url); } catch { throw new HttpError(400, "Ungültige Repo-URL."); }
    return url;
  }
  if (allowLocal) return url;
  throw new HttpError(400, "Nur https://-URLs sind erlaubt (z. B. https://github.com/<benutzer>/prompt-vault-data.git).");
}

export function validatePublicUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
    return `${u.origin}`;
  } catch {
    throw new HttpError(400, "Ungültige öffentliche Adresse (z. B. https://prompt-vault.example.com).");
  }
}

function conflicts(c: ConfigService, checks: [string, string, boolean][]): void {
  const src = c.get().sources;
  const bad = checks.filter(([field, , provided]) => provided && src[field] === "env").map(([, label]) => label);
  if (bad.length) throw new HttpError(409, `Per Umgebungsvariable festgelegt (im Stack ändern): ${bad.join(", ")}.`);
}

/** Daten-Repo: prüfen, speichern, klonen/umstellen. */
export async function saveRepoSettings(d: OpsDeps, input: Record<string, unknown>): Promise<void> {
  const cur = d.config.get();
  const url = input.url !== undefined ? validateRepoUrl(str(input.url) ?? "", d.allowLocalRepos) : cur.repo?.url;
  if (!url) throw new HttpError(400, "Repo-URL fehlt.");
  const token = input.removeToken === true ? undefined : str(input.token, 400) || cur.repo?.token;
  const userName = input.userName !== undefined ? str(input.userName, 100) : undefined;
  const userEmail = input.userEmail !== undefined ? str(input.userEmail, 200) : undefined;
  conflicts(d.config, [
    ["repoUrl", "Repo-URL", input.url !== undefined && url !== cur.repo?.url],
    ["repoToken", "Zugangstoken", !!input.token || input.removeToken === true],
    ["userName", "Git-Name", userName !== undefined && userName !== cur.repo?.userName],
    ["userEmail", "Git-E-Mail", userEmail !== undefined && userEmail !== cur.repo?.userEmail],
  ]);

  try {
    await d.repo.check({ url, token });
  } catch (e) {
    throw new HttpError(400, `Das Repo ist nicht erreichbar oder der Zugang reicht nicht: ${redact((e as Error).message, token).split("\n")[0]}`);
  }

  await d.settings.update((s) => {
    const prev = s.repo ?? {};
    s.repo = { ...prev, url };
    if (input.removeToken === true) delete s.repo.token;
    else if (typeof input.token === "string" && input.token.trim()) s.repo.token = input.token.trim();
    if (userName !== undefined) s.repo.userName = userName;
    if (userEmail !== undefined) s.repo.userEmail = userEmail;
  });
  try {
    await d.repo.apply(d.config.get().repo);
  } catch (e) {
    throw new HttpError(500, `Gespeichert, aber das Einrichten des Repos schlug fehl: ${redact((e as Error).message, token).split("\n")[0]}`);
  }
}

/** Zugang (Rollen, Benutzerlisten). */
export async function saveAccessSettings(d: OpsDeps, input: Record<string, unknown>): Promise<void> {
  const requiredRole = input.requiredRole !== undefined ? str(input.requiredRole, 100) : undefined;
  const adminRole = input.adminRole !== undefined ? str(input.adminRole, 100) : undefined;
  const allowedUsers = input.allowedUsers !== undefined ? strList(input.allowedUsers) : undefined;
  const adminUsers = input.adminUsers !== undefined ? strList(input.adminUsers)?.map((x) => x.toLowerCase()) : undefined;
  if ((input.requiredRole !== undefined && requiredRole === undefined) || (input.adminRole !== undefined && adminRole === undefined) ||
      (input.allowedUsers !== undefined && !allowedUsers) || (input.adminUsers !== undefined && !adminUsers)) {
    throw new HttpError(400, "Ungültige Eingabe.");
  }
  conflicts(d.config, [
    ["requiredRole", "Benutzerrolle", requiredRole !== undefined],
    ["adminRole", "Administratorrolle", adminRole !== undefined],
    ["allowedUsers", "Erlaubte Benutzer", allowedUsers !== undefined],
  ]);
  const before = d.settings.get();
  const cBefore = d.config.get();
  const hadAdmin = !!cBefore.adminRole || cBefore.adminUsers.length > 0; // sonst gilt "erster Benutzer wird Administrator"
  await d.settings.update((s) => {
    if (requiredRole !== undefined || adminRole !== undefined) {
      s.entra = { ...(s.entra ?? {}) };
      if (requiredRole !== undefined) s.entra.requiredRole = requiredRole;
      if (adminRole !== undefined) s.entra.adminRole = adminRole;
    }
    if (allowedUsers !== undefined) s.allowedUsers = allowedUsers;
    if (adminUsers !== undefined) s.adminUsers = adminUsers;
  });
  const c = d.config.get();
  const noAdmin = hadAdmin && !c.adminRole && c.adminUsers.length === 0;
  const noAccess = !c.requiredRole && c.allowedUsers.length === 0 && !c.adminRole && c.adminUsers.length === 0;
  if (noAdmin || noAccess) {
    await d.settings.update((s) => {
      for (const k of Object.keys(s)) delete (s as Record<string, unknown>)[k]; // exakt zurückrollen
      Object.assign(s, before);
    });
    throw new HttpError(400, noAdmin ? "Es muss mindestens ein Administrator (Rolle oder Benutzer) bleiben." : "Der Zugang wäre nicht mehr geregelt.");
  }
}

/** Entra-Zugangsdaten von Hand (wenn die App schon existiert). */
export async function saveEntraManual(d: OpsDeps, input: Record<string, unknown>): Promise<void> {
  const tenantId = str(input.tenantId, 100);
  const clientId = str(input.clientId, 100);
  const clientSecret = str(input.clientSecret, 400);
  const publicUrl = input.publicUrl !== undefined && input.publicUrl !== "" ? validatePublicUrl(String(input.publicUrl)) : undefined;
  conflicts(d.config, [
    ["tenantId", "Mandanten-ID", !!tenantId],
    ["clientId", "Client-ID", !!clientId],
    ["clientSecret", "Client-Secret", !!clientSecret],
    ["publicUrl", "Öffentliche Adresse", !!publicUrl],
  ]);
  await d.settings.update((s) => {
    s.entra = { ...(s.entra ?? {}) };
    if (tenantId) s.entra.tenantId = tenantId;
    if (clientId) s.entra.clientId = clientId;
    if (clientSecret) s.entra.clientSecret = clientSecret;
    if (publicUrl) s.publicUrl = publicUrl;
  });
  if (!d.config.get().entra) throw new HttpError(400, "Mandanten-ID, Client-ID und Client-Secret sind erforderlich.");
}

/** Ergebnis der automatischen Anlage übernehmen. */
export async function saveProvisioned(d: OpsDeps, r: ProvisionResult, publicUrl: string): Promise<void> {
  await d.settings.update((s) => {
    if (d.config.get().sources.publicUrl !== "env") s.publicUrl = publicUrl;
    s.entra = { ...(s.entra ?? {}), tenantId: r.tenantId, clientId: r.clientId, clientSecret: r.clientSecret, requiredRole: r.userRole, adminRole: r.adminRole };
    s.adminUsers = [...new Set([...(s.adminUsers ?? []), r.adminUpn.toLowerCase(), r.adminOid.toLowerCase()])];
  });
}
