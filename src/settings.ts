import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export interface Settings {
  publicUrl?: string;
  entra?: { tenantId?: string; clientId?: string; clientSecret?: string; requiredRole?: string; adminRole?: string };
  allowedUsers?: string[];
  adminUsers?: string[];
  repo?: { url?: string; token?: string; userName?: string; userEmail?: string };
}

const PREFIX = "enc:v1:";

function seal(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), data]).toString("base64url");
}

function unseal(value: string, key: Buffer): string | undefined {
  if (!value.startsWith(PREFIX)) return value; // Klartext (z. B. von Hand eingetragen)
  try {
    const raw = Buffer.from(value.slice(PREFIX.length), "base64url");
    const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  } catch {
    return undefined; // falscher Schlüssel oder beschädigt
  }
}

/**
 * Persistente Einstellungen in einer JSON-Datei (Modus 0600). Geheimnisse (Entra-Secret, Git-Token)
 * liegen verschlüsselt (AES-256-GCM) vor. Schlüsselmaterial: SETTINGS_KEY aus der Umgebung, sonst das
 * Session-Secret im selben Ordner (Schutz gegen versehentliches Mitkopieren, nicht gegen Zugriff auf das Volume).
 */
export class SettingsStore {
  private data: Settings = {};
  private queue: Promise<unknown> = Promise.resolve();
  private key: Buffer;

  constructor(private file: string, keyMaterial: string) {
    this.key = scryptSync(keyMaterial, "prompt-vault-settings", 32);
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, "utf8")) as Settings;
      const open = (v?: string) => (v ? unseal(v, this.key) : undefined);
      if (raw.entra?.clientSecret) raw.entra.clientSecret = open(raw.entra.clientSecret);
      if (raw.repo?.token) raw.repo.token = open(raw.repo.token);
      this.data = raw;
    } catch {
      this.data = {};
    }
  }

  get(): Settings {
    return JSON.parse(JSON.stringify(this.data)) as Settings;
  }

  /** Ändert die Einstellungen atomar und schreibt sie sofort. */
  update(fn: (s: Settings) => void): Promise<void> {
    const p = this.queue.then(async () => {
      const next = this.get();
      fn(next);
      const out = JSON.parse(JSON.stringify(next)) as Settings;
      if (out.entra?.clientSecret) out.entra.clientSecret = seal(out.entra.clientSecret, this.key);
      if (out.repo?.token) out.repo.token = seal(out.repo.token, this.key);
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
      await fs.rename(tmp, this.file);
      this.data = next;
    });
    this.queue = p.catch(() => undefined);
    return p;
  }
}
