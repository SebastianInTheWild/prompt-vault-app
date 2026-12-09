import { promises as fs } from "node:fs";
import path from "node:path";
import { gitRun } from "./git.js";
import type { RepoConfig } from "./config.js";
import type { PromptStore } from "./store.js";

/** Vergleichsform einer Git-URL: ohne Zugangsdaten, ohne ".git" und Slash am Ende, kleingeschrieben. */
export function normalizeUrl(u: string): string {
  return u.trim().replace(/\/\/[^/@\s]+@/, "//").replace(/\/+$/, "").replace(/\.git$/, "").toLowerCase();
}

/**
 * Hält das Daten-Repo im Datenordner bereit (Clone, Identität) und stellt den Speicher darauf ein.
 * Ändert sich die URL, wird der alte Klon beiseitegelegt (nie gelöscht) und neu geklont.
 */
export class RepoManager {
  readonly repoDir: string;
  readonly promptsDir: string;

  constructor(dataDir: string, private store: PromptStore) {
    this.repoDir = path.join(path.resolve(dataDir), "repo");
    this.promptsDir = path.join(this.repoDir, "prompts");
  }

  /** Prüft URL und Zugang, ohne etwas zu verändern. Wirft mit bereinigter Meldung. */
  async check(cfg: Pick<RepoConfig, "url" | "token">): Promise<void> {
    const base = path.dirname(this.repoDir);
    await fs.mkdir(base, { recursive: true });
    await gitRun(["ls-remote", "--heads", cfg.url], base, cfg.token); // leere Repos sind erlaubt
  }

  async apply(cfg: RepoConfig | undefined): Promise<void> {
    if (!cfg?.url) {
      this.store.configure(null);
      return;
    }
    const base = path.dirname(this.repoDir);
    await fs.mkdir(base, { recursive: true });
    const exists = await fs.stat(path.join(this.repoDir, ".git")).then(() => true, () => false);
    let keep = exists;
    if (exists) {
      const origin = await gitRun(["remote", "get-url", "origin"], this.repoDir).then((s) => s.trim(), () => "");
      if (normalizeUrl(origin) !== normalizeUrl(cfg.url)) keep = false;
    }
    if (!keep) {
      if (await fs.stat(this.repoDir).then(() => true, () => false)) {
        await fs.rename(this.repoDir, `${this.repoDir}.alt-${Date.now()}`);
      }
      await gitRun(["clone", cfg.url, this.repoDir], base, cfg.token);
    }
    await gitRun(["config", "--local", "user.name", cfg.userName], this.repoDir);
    await gitRun(["config", "--local", "user.email", cfg.userEmail], this.repoDir);
    await gitRun(["config", "--local", "push.autoSetupRemote", "true"], this.repoDir);
    await fs.mkdir(this.promptsDir, { recursive: true });
    this.store.configure({ dir: this.promptsDir, gitEnabled: true, gitPush: true, token: cfg.token });
    await this.store.init();
  }
}
