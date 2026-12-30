import { ValidationError } from "../core/errors.js";
import { dateFormatter, startOfDay, wallDate } from "../core/time.js";
import { KINDS, type Actor, type Entry, type Kind } from "../core/types.js";
import { EntryStore, validatePath, type BatchOp, type StoreContext } from "../storage/entries.js";
import { ENTRY_SELECT, rowToEntry } from "../storage/entry-row.js";
import { subjectTimezone } from "./recall.js";
import {
  clean,
  defaultExpiry,
  HEADINGS,
  isJournalPath,
  JOURNAL_HEADER,
  oneLine,
  pad,
  parse,
  pathSubject,
  relationshipAgent,
  relationshipPath,
  renderEntries,
} from "./render-format.js";

export { HEADINGS, isJournalPath, relationshipAgent, relationshipPath };

const SHARED = "this fact is shared by every user; an agent bound to one of them cannot change it";

export interface PathOptions {
  /** Whose file: needed for `people/` and the journal; `peers/<id>.md` names its own. */
  user?: string | null;
}

export type WriteResult =
  | { ok: true; added: number; edited: number; archived: number; content: string; warning?: string }
  | { ok: false; issues: string[]; content: string };

export async function readPath(
  ctx: StoreContext,
  path: string,
  opts: PathOptions = {},
  show = (text: string) => text,
): Promise<string> {
  const subject = pathSubject(path, opts.user);
  if (isJournalPath(path)) return renderJournal(ctx, path, subject, show);
  const issues = validatePath(path, subject);
  if (issues.length) throw new ValidationError(issues);
  return renderEntries(path, await fileEntries(ctx, path, subject), show);
}

export async function writePath(
  ctx: StoreContext,
  store: EntryStore,
  path: string,
  content: string,
  actor: Actor,
  opts: PathOptions = {},
): Promise<WriteResult> {
  const subject = pathSubject(path, opts.user);
  if (isJournalPath(path) || path.startsWith("journal/")) {
    throw new ValidationError([`${path} is read-only; edit peers/<subject>.md or MEMORY.md instead`]);
  }
  const pathIssues = validatePath(path, subject);
  if (pathIssues.length) throw new ValidationError(pathIssues);

  const existing = await fileEntries(ctx, path, subject);
  const parsed = parse(content);
  const lines = parsed.lines;

  if (!parsed.bullets.length && existing.length) {
    return {
      ok: true,
      added: 0,
      edited: 0,
      archived: 0,
      content: renderEntries(path, existing),
      warning: `${path} came back empty; nothing was archived. Delete bullets one by one, or use forget.`,
    };
  }

  const byId = new Map(existing.map((e) => [e.id, e]));
  const agent = actor.author !== "user" && actor.author !== "app";
  const shared = (e: Entry) => agent && e.user !== subject;
  const lineIssues = new Map<number, string[]>();
  const note = (line: number, issue: string) => lineIssues.set(line, [...(lineIssues.get(line) ?? []), issue]);
  const ops: BatchOp[] = [];
  const opLine: (number | null)[] = [];
  const seen = new Set<string>();
  const now = ctx.now();

  for (const line of parsed.stray) note(line, "facts are bullets starting with '- '");
  for (const b of parsed.bullets) {
    if (b.kind === null) {
      note(b.line, `unknown section "${b.heading}"; use one of: ${KINDS.map((k) => HEADINGS[k]).join(", ")}`);
      continue;
    }
    if (!b.id) {
      ops.push({
        op: "add",
        input: {
          path,
          user: subject,
          kind: b.kind,
          content: b.content,
          basis: "explicit",
          ...(b.kind === "state" ? { expiresAt: defaultExpiry(now) } : {}),
        },
      });
      opLine.push(b.line);
      continue;
    }
    const current = byId.get(b.id);
    if (!current) {
      note(b.line, `x:${b.id} is not in this file; delete the comment to add the line as a new fact`);
      continue;
    }
    if (seen.has(b.id)) {
      note(b.line, `x:${b.id} appears twice`);
      continue;
    }
    seen.add(b.id);
    const patch: { content?: string; kind?: Kind; expiresAt?: string } = {};
    if (b.content !== oneLine(current.content).trim()) patch.content = b.content;
    if (b.kind !== current.kind) {
      patch.kind = b.kind;
      if (b.kind === "state" && !current.expiresAt) patch.expiresAt = defaultExpiry(now);
    }
    if (!Object.keys(patch).length) continue;
    if (shared(current)) {
      note(b.line, SHARED);
      continue;
    }
    const expectedVersion = actor.author === "user" ? undefined : b.version;
    ops.push({ op: "edit", id: b.id, patch, ...(expectedVersion !== undefined ? { expectedVersion } : {}) });
    opLine.push(b.line);
  }
  const general: string[] = [];
  for (const e of existing) {
    if (seen.has(e.id)) continue;
    if (shared(e)) {
      general.push(`removing ${e.id}: ${SHARED}`);
      continue;
    }
    ops.push({ op: "archive", id: e.id, reason: "removed in file" });
    opLine.push(null);
  }

  const refused = lineIssues.size > 0 || general.length > 0;
  const result = await store.applyBatch(ops, actor, { dryRun: refused });
  if (!result.ok) {
    result.issues.forEach((issues, i) => {
      const line = opLine[i];
      const op = ops[i];
      for (const issue of issues) {
        if (line != null) note(line, issue);
        else general.push(`removing ${op?.op === "archive" ? op.id : "a line"}: ${issue}`);
      }
    });
  } else if (!refused) {
    const count = (op: BatchOp["op"]) => ops.filter((o) => o.op === op).length;
    return {
      ok: true,
      added: count("add"),
      edited: count("edit"),
      archived: count("archive"),
      content: renderEntries(path, await fileEntries(ctx, path, subject)),
    };
  }

  const out = [...lines];
  for (const [line, issues] of lineIssues)
    out[line] = `${out[line]} <!-- xavier: not saved: ${clean(issues.join("; "))} -->`;
  const headerAt = out.findIndex((l) => l.trim() !== "");
  for (const g of general.reverse()) out.splice(headerAt + 1, 0, `<!-- xavier: not saved: ${clean(g)} -->`);
  const issues = [
    ...[...lineIssues].sort(([a], [b]) => a - b).flatMap(([line, list]) => list.map((i) => `line ${line + 1}: ${i}`)),
    ...general,
  ];
  return { ok: false, issues, content: out.join("\n") };
}

async function fileEntries(ctx: StoreContext, path: string, subject: string | null): Promise<Entry[]> {
  const subjectClause =
    path === "MEMORY.md" ? "(e.subject IS NULL OR e.subject = ?)" : "coalesce(e.subject, '') = coalesce(?, '')";
  const { rows } = await ctx.db.execute(
    `SELECT ${ENTRY_SELECT} FROM entries e
      WHERE e.ns = ? AND e.path = ? AND e.status = 'active' AND (e.expires_at IS NULL OR e.expires_at > ?) AND ${subjectClause}
      ORDER BY e.created_at, e.id`,
    [ctx.ns, path, ctx.now().toISOString(), subject],
  );
  return rows.map(rowToEntry);
}

async function renderJournal(
  ctx: StoreContext,
  path: string,
  subject: string | null,
  show: (text: string) => string,
): Promise<string> {
  const match = /^journal\/(\d{4})-(\d{2})\.md$/.exec(path);
  if (!match) throw new ValidationError([`${path} is not a journal path`]);
  const y = Number(match[1]);
  const m = Number(match[2]);
  const tz = await subjectTimezone(ctx, subject);
  const from = startOfDay({ y, m, d: 1 }, tz);
  const to = startOfDay(m === 12 ? { y: y + 1, m: 1, d: 1 } : { y, m: m + 1, d: 1 }, tz);
  const { rows } = await ctx.db.execute(
    `SELECT id, type, content, created_at FROM journal
      WHERE ns = ? AND archived_at IS NULL AND type <> 'proposal' AND (subject IS NULL OR subject = ?) AND created_at >= ? AND created_at < ?
      ORDER BY created_at, seq`,
    [ctx.ns, subject, from.toISOString(), to.toISOString()],
  );
  const clock = dateFormatter("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const out = [JOURNAL_HEADER, `# Journal ${path.slice(8, 15)}`];
  let day = "";
  for (const r of rows) {
    const at = new Date(String(r.created_at));
    const w = wallDate(at, tz);
    const d = `${w.y}-${pad(w.m)}-${pad(w.d)}`;
    if (d !== day) out.push("", `## ${d}`);
    day = d;
    out.push(
      `- ${clock.format(at)} ${String(r.type).replace("_", " ")}: ${show(oneLine(String(r.content)))} <!-- x:${String(r.id)} -->`,
    );
  }
  return `${out.join("\n")}\n`;
}
