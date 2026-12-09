import { promises as fs } from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import { gitRun } from "./git.js";

export interface PromptMeta {
  id: string;
  title: string;
  description?: string;
  tags: string[];
  created: string;
  updated: string;
}
export interface Prompt extends PromptMeta {
  content: string;
}
export interface StoreOptions {
  dir: string;
  gitEnabled?: boolean;
  gitPush?: boolean;
}

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export function slugify(title: string): string {
  const s = title
    .replace(/[äÄ]/g, "ae")
    .replace(/[öÖ]/g, "oe")
    .replace(/[üÜ]/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return s || "prompt";
}

export function normalizeTags(tags?: string[]): string[] {
  const set = new Set((tags ?? []).map((t) => String(t).trim().toLowerCase()).filter(Boolean));
  return [...set].sort();
}

export function isValidId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 100 && ID_RE.test(id);
}

export class NotReadyError extends Error {
  constructor() {
    super("Daten-Repo ist noch nicht eingerichtet");
  }
}

export class PromptStore {
  private queue: Promise<unknown> = Promise.resolve();
  private dir: string;
  private gitEnabled: boolean;
  private gitPush: boolean;
  private token?: string;
  private ready: boolean;

  /** Ohne `dir` startet der Speicher unkonfiguriert (Einrichtungsmodus) und lehnt Zugriffe ab. */
  constructor(opts?: Partial<StoreOptions> & { token?: string }) {
    this.dir = path.resolve(opts?.dir ?? ".");
    this.ready = !!opts?.dir;
    this.gitEnabled = opts?.gitEnabled ?? true;
    this.gitPush = opts?.gitPush ?? false;
    this.token = opts?.token;
  }

  isReady(): boolean {
    return this.ready;
  }

  /** Stellt Ordner und Git-Verhalten zur Laufzeit um; null = zurück in den unkonfigurierten Zustand. */
  configure(opts: { dir: string; gitEnabled: boolean; gitPush: boolean; token?: string } | null): void {
    if (!opts) {
      this.ready = false;
      return;
    }
    this.dir = path.resolve(opts.dir);
    this.gitEnabled = opts.gitEnabled;
    this.gitPush = opts.gitPush;
    this.token = opts.token;
    this.ready = true;
  }

  private assertReady(): void {
    if (!this.ready) throw new NotReadyError();
  }

  async init(): Promise<void> {
    if (!this.ready) return;
    await fs.mkdir(this.dir, { recursive: true });
    if (this.gitEnabled && this.gitPush) {
      try {
        await gitRun(["pull", "--rebase", "--autostash"], this.dir, this.token);
      } catch (e) {
        console.error("git pull fehlgeschlagen:", (e as Error).message);
      }
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private file(id: string): string {
    return path.join(this.dir, `${id}.md`);
  }

  private async git(action: "add" | "update" | "delete", title: string, id: string): Promise<void> {
    if (!this.gitEnabled) return;
    const f = `${id}.md`;
    try {
      const t = this.token;
      if (action === "delete") await gitRun(["rm", "--cached", "--ignore-unmatch", "-q", "--", f], this.dir, t);
      else await gitRun(["add", "--", f], this.dir, t);
      await gitRun(["commit", "--only", "-m", `${action} prompt: ${title}`, "--", f], this.dir, t);
      if (this.gitPush) await gitRun(["push"], this.dir, t);
    } catch (e) {
      console.error("git-Fehler:", (e as Error).message);
    }
  }

  private serialize(p: Prompt): string {
    const data: Record<string, unknown> = { title: p.title };
    if (p.description) data.description = p.description;
    data.tags = p.tags;
    data.created = p.created;
    data.updated = p.updated;
    return matter.stringify(p.content, data);
  }

  private parse(id: string, raw: string): Prompt {
    const { data, content } = matter(raw);
    const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? ""));
    return {
      id,
      title: String(data.title ?? id),
      ...(data.description ? { description: String(data.description) } : {}),
      tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
      created: iso(data.created),
      updated: iso(data.updated),
      content: content.replace(/^\r?\n/, "").replace(/\r?\n$/, ""),
    };
  }

  async get(id: string): Promise<Prompt | null> {
    this.assertReady();
    if (!isValidId(id)) return null;
    try {
      return this.parse(id, await fs.readFile(this.file(id), "utf8"));
    } catch {
      return null;
    }
  }

  private async all(): Promise<Prompt[]> {
    this.assertReady();
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    const out: Prompt[] = [];
    for (const n of names) {
      if (!n.endsWith(".md")) continue;
      const id = n.slice(0, -3);
      if (!isValidId(id)) continue;
      try {
        out.push(this.parse(id, await fs.readFile(path.join(this.dir, n), "utf8")));
      } catch (e) {
        console.error(`Datei ${n} nicht lesbar:`, (e as Error).message);
      }
    }
    return out;
  }

  async list(filter: { tags?: string[]; query?: string } = {}): Promise<Prompt[]> {
    const tags = normalizeTags(filter.tags);
    const q = filter.query?.trim().toLowerCase();
    let items = await this.all();
    if (tags.length) items = items.filter((p) => tags.every((t) => p.tags.includes(t)));
    if (q) {
      items = items.filter((p) =>
        [p.title, p.description ?? "", p.content, ...p.tags].some((s) => s.toLowerCase().includes(q)),
      );
    }
    return items.sort((a, b) => b.updated.localeCompare(a.updated));
  }

  async tags(): Promise<{ tag: string; count: number }[]> {
    const counts = new Map<string, number>();
    for (const p of await this.all()) for (const t of p.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => a.tag.localeCompare(b.tag));
  }

  create(input: { title: string; content: string; tags?: string[]; description?: string }): Promise<Prompt> {
    return this.enqueue(async () => {
      this.assertReady();
      const base = slugify(input.title);
      let id = base;
      for (let n = 2; ; n++) {
        try {
          await fs.access(this.file(id));
          id = `${base}-${n}`;
        } catch {
          break;
        }
      }
      const now = new Date().toISOString();
      const description = input.description?.trim();
      const p: Prompt = {
        id,
        title: input.title.trim(),
        ...(description ? { description } : {}),
        tags: normalizeTags(input.tags),
        created: now,
        updated: now,
        content: input.content,
      };
      await fs.writeFile(this.file(id), this.serialize(p), "utf8");
      await this.git("add", p.title, id);
      return p;
    });
  }

  update(
    id: string,
    patch: { title?: string; content?: string; tags?: string[]; description?: string },
  ): Promise<Prompt | null> {
    return this.enqueue(async () => {
      const cur = await this.get(id);
      if (!cur) return null;
      const description = patch.description !== undefined ? patch.description.trim() : cur.description;
      const next: Prompt = {
        id,
        title: patch.title?.trim() || cur.title,
        ...(description ? { description } : {}),
        tags: patch.tags !== undefined ? normalizeTags(patch.tags) : cur.tags,
        created: cur.created,
        updated: new Date().toISOString(),
        content: patch.content ?? cur.content,
      };
      await fs.writeFile(this.file(id), this.serialize(next), "utf8");
      await this.git("update", next.title, id);
      return next;
    });
  }

  delete(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const cur = await this.get(id);
      if (!cur) return false;
      await fs.unlink(this.file(id));
      await this.git("delete", cur.title, id);
      return true;
    });
  }
}
