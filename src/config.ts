import type { SettingsStore } from "./settings.js";

export type Source = "env" | "settings" | "default" | "none";

export interface RepoConfig {
  url: string;
  token?: string;
  userName: string;
  userEmail: string;
}

export interface EffectiveConfig {
  publicUrl?: string;
  entra?: { tenantId: string; clientId: string; clientSecret: string };
  requiredRole?: string;
  adminRole?: string;
  allowedUsers: string[];
  adminUsers: string[];
  legacyToken?: string;
  repo?: RepoConfig;
  /** Wenn gesetzt, wird dieser Ordner direkt genutzt (Entwicklung/Tests) statt eines geklonten Daten-Repos. */
  promptsDirOverride?: string;
  sources: Record<string, Source>;
}

const list = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const pick = (e: string | undefined, s: string | undefined): [string | undefined, Source] =>
  e ? [e, "env"] : s ? [s, "settings"] : [undefined, "none"];

/** Führt Umgebungsvariablen (haben Vorrang) und gespeicherte Einstellungen zusammen. */
export class ConfigService {
  constructor(private env: NodeJS.ProcessEnv, private settings: SettingsStore) {}

  get(): EffectiveConfig {
    const e = this.env;
    const s = this.settings.get();
    const src: Record<string, Source> = {};

    const [publicUrl, pu] = pick(e.PUBLIC_URL, s.publicUrl);
    src.publicUrl = pu;
    const [tenantId, st] = pick(e.ENTRA_TENANT_ID, s.entra?.tenantId);
    const [clientId, sc] = pick(e.ENTRA_CLIENT_ID, s.entra?.clientId);
    const [clientSecret, ss] = pick(e.ENTRA_CLIENT_SECRET, s.entra?.clientSecret);
    src.tenantId = st;
    src.clientId = sc;
    src.clientSecret = ss;

    // REQUIRED_ROLE: leer/ungesetzt = Einstellung oder Standard; "none" schaltet die Rollenprüfung bewusst ab.
    // (Compose reicht ungesetzte Variablen als leeren Text durch; das darf nie die Prüfung abschalten.)
    let requiredRole: string | undefined;
    if (e.REQUIRED_ROLE?.trim()) {
      requiredRole = e.REQUIRED_ROLE.trim().toLowerCase() === "none" ? undefined : e.REQUIRED_ROLE.trim();
      src.requiredRole = "env";
    } else if (s.entra?.requiredRole !== undefined) {
      requiredRole = s.entra.requiredRole.trim() || undefined;
      src.requiredRole = "settings";
    } else {
      requiredRole = "PromptVault.User";
      src.requiredRole = "default";
    }
    const [adminRole, sar] = pick(e.ADMIN_ROLE, s.entra?.adminRole);
    src.adminRole = sar;

    const envAllowed = list(e.ALLOWED_USERS);
    src.allowedUsers = envAllowed.length ? "env" : s.allowedUsers?.length ? "settings" : "none";
    const allowedUsers = envAllowed.length ? envAllowed : s.allowedUsers ?? [];
    const adminUsers = [...new Set([...list(e.ADMIN_USERS), ...(s.adminUsers ?? [])].map((x) => x.toLowerCase()))];
    src.adminUsers = list(e.ADMIN_USERS).length ? "env" : adminUsers.length ? "settings" : "none";

    const [url, su] = pick(e.REPO_URL, s.repo?.url);
    const [token, stk] = pick(e.GITHUB_TOKEN, s.repo?.token);
    const [userName, sn] = pick(e.GIT_USER_NAME, s.repo?.userName);
    const [userEmail, sm] = pick(e.GIT_USER_EMAIL, s.repo?.userEmail);
    src.repoUrl = su;
    src.repoToken = stk;
    src.userName = sn;
    src.userEmail = sm;

    return {
      publicUrl: publicUrl?.replace(/\/$/, ""),
      entra: tenantId && clientId && clientSecret ? { tenantId, clientId, clientSecret } : undefined,
      requiredRole,
      adminRole,
      allowedUsers,
      adminUsers,
      legacyToken: e.AUTH_TOKEN || undefined,
      repo: url ? { url, token, userName: userName ?? "Prompt Vault", userEmail: userEmail ?? "prompt-vault@localhost" } : undefined,
      promptsDirOverride: e.PROMPTS_DIR || undefined,
      sources: src,
    };
  }

  /** Läuft der Dienst unkonfiguriert? Dann gilt der Einrichtungsmodus. */
  needsSetup(): boolean {
    const c = this.get();
    return !c.entra && !c.legacyToken;
  }
}
