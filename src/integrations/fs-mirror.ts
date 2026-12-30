import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { ConflictError } from "../core/errors.js";
import type { Memory } from "../core/memory.js";
import { isJournalPath } from "../recall/render.js";
import type { Actor } from "../core/types.js";

const STATE_FILE = ".xavier-mirror.json";
const CONFLICT_SUFFIX = ".conflict.md";

export interface MirrorOptions {
  /** The folder. Created with owner-only permissions; it holds personal data. */
  dir: string;
  user: string;
  /** Who edits on disk. Default the user. */
  actor?: Actor;
  /** How often `mirror` syncs. Default 2 seconds. */
  intervalMs?: number;
  onSync?(report: SyncReport): void;
  onError?(err: unknown): void;
}

export interface SyncReport {
  /** Files written from memory. */
  written: string[];
  /** Files whose edits were saved to memory. */
  saved: string[];
  /** Files deleted on disk and written back: deleting a file never forgets anything. */
  restored: string[];
  /** Files deleted because memory no longer has anything in them. */
  removed: string[];
  /** Files with edits that could not be saved; the file now says why, line by line. */
  rejected: { path: string; issues: string[] }[];
  /** Edits that lost to a newer change in memory, kept as `<file>.conflict.md`. */
  conflicts: string[];
}

interface State {
  files: Record<string, string>;
  rejected: Record<string, string>;
}

/** One sync in both directions. Safe to run from cron or a file watcher. */
export async function sync(memory: Memory, opts: MirrorOptions): Promise<SyncReport> {
  const report: SyncReport = { written: [], saved: [], restored: [], removed: [], rejected: [], conflicts: [] };
  await mkdir(opts.dir, { recursive: true, mode: 0o700 });
  const state = await loadState(opts.dir);
  const actor = opts.actor ?? { author: "user" };
  const scanned = await scan(opts.dir);
  const onDisk = new Map(
    await Promise.all(scanned.map(async (path) => [path, await readFile(join(opts.dir, path), "utf8")] as const)),
  );
  const next: State = { files: {}, rejected: {} };

  for (const [path, text] of onDisk) {
    const h = hash(text);
    if (state.files[path] === h || isJournalPath(path)) continue;
    if (state.rejected[path] === h) {
      next.rejected[path] = h;
      continue;
    }
    try {
      const result = await memory.importFile(path, text, { user: opts.user, actor });
      if (result.ok) {
        report.saved.push(path);
        continue;
      }
      report.rejected.push({ path, issues: result.issues });
      await atomicWrite(opts.dir, path, result.content);
      next.rejected[path] = hash(result.content);
    } catch (err) {
      if (err instanceof ConflictError) {
        await atomicWrite(opts.dir, path.replace(/\.md$/, CONFLICT_SUFFIX), text);
        report.conflicts.push(path);
        continue;
      }
      report.rejected.push({ path, issues: [err instanceof Error ? err.message : String(err)] });
      next.rejected[path] = h;
    }
  }

  const exported = new Set<string>();
  for (const { path, content } of await memory.export({ user: opts.user })) {
    exported.add(path);
    if (next.rejected[path]) {
      const prevHash = state.files[path];
      if (prevHash) next.files[path] = prevHash;
      continue;
    }
    const current = onDisk.get(path);
    if (current !== content) {
      await atomicWrite(opts.dir, path, content);
      (state.files[path] && current === undefined ? report.restored : report.written).push(path);
    }
    next.files[path] = hash(content);
  }
  const toRemove = [...onDisk.entries()]
    .filter(([path, text]) => !exported.has(path) && !next.rejected[path] && state.files[path] === hash(text))
    .map(([path]) => path);
  await Promise.all(toRemove.map((path) => unlink(join(opts.dir, path))));
  report.removed.push(...toRemove);

  await atomicWrite(opts.dir, STATE_FILE, JSON.stringify(next, null, 2));
  opts.onSync?.(report);
  return report;
}

/**
 * Keeps the folder in sync until `stop()`: one `sync` at once (catching edits made while
 * nothing ran), then one every `intervalMs`. Errors go to `onError`; the next pass retries.
 */
export function mirror(memory: Memory, opts: MirrorOptions): { stop(): void; done: Promise<void> } {
  let stopped = false;
  const isStopped = (): boolean => stopped;
  let wake: (() => void) | null = null;
  const done = (async () => {
    while (!isStopped()) {
      try {
        await sync(memory, opts);
      } catch (err) {
        opts.onError?.(err);
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, opts.intervalMs ?? 2000);
      });
    }
  })();
  return {
    stop() {
      stopped = true;
      wake?.();
    },
    done,
  };
}

async function scan(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (at: string) => {
    const entries = (await readdir(at, { withFileTypes: true })).filter((d) => !d.name.startsWith("."));
    await Promise.all(
      entries.map(async (d) => {
        const full = join(at, d.name);
        if ((await lstat(full)).isSymbolicLink()) return;
        if (d.isDirectory()) await walk(full);
        else if (d.name.endsWith(".md") && !d.name.endsWith(CONFLICT_SUFFIX))
          out.push(relative(dir, full).split(sep).join("/"));
      }),
    );
  };
  await walk(dir);
  return out.sort();
}

async function loadState(dir: string): Promise<State> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, STATE_FILE), "utf8")) as Partial<State> | null;
    return { files: parsed?.files ?? {}, rejected: parsed?.rejected ?? {} };
  } catch {
    return { files: {}, rejected: {} };
  }
}

async function atomicWrite(dir: string, path: string, content: string): Promise<void> {
  const full = join(dir, path);
  await mkdir(dirname(full), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(full), `.${Math.random().toString(36).slice(2)}.tmp`);
  await writeFile(tmp, content, { mode: 0o600 });
  await rename(tmp, full);
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
