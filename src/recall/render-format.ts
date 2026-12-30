import { ValidationError } from "../core/errors.js";
import { KINDS, type Entry, type Kind } from "../core/types.js";
import { FRESH_FOR_DAYS } from "./recall.js";

/** Section headings, one per kind, in the order files are rendered. */
export const HEADINGS: Record<Kind, string> = {
  identity: "Identity",
  attribute: "Attributes",
  relationship: "Relationships",
  rapport: "Rapport",
  instruction: "Instructions",
  preference: "Preferences",
  state: "Current state",
  commitment: "Commitments",
  goal: "Goals",
  watch: "Watches",
  routine: "Routines",
  insight: "Insights",
  episode: "Episodes",
};

const EDITABLE_HEADER =
  "<!-- xavier: editable. One fact per bullet, under a ## heading for its kind. Editing a bullet corrects it; deleting one archives it (use forget to erase). -->";
export const JOURNAL_HEADER =
  "<!-- xavier: read-only. Rebuilt from the journal; edits here are not saved. To change a fact, edit peers/<subject>.md or MEMORY.md. -->";

const ID_NOTE = /\s*<!--\s*x:(\S+)\s+v(\d+)\s*-->\s*$/;
const NOT_SAVED_NOTE = /\s*<!--\s*xavier: not saved:[^>]*-->/g;
const DAY_MS = 86_400_000;

export interface Bullet {
  line: number;
  id: string | null;
  version: number | undefined;
  content: string;
  kind: Kind | null;
  heading: string;
}

/** Which subject a path belongs to. A `peers/` file names its own and must match `subject` when one is given. */
export function pathSubject(path: string, subject: string | null | undefined): string | null {
  const peer = /^peers\/(.+)\.md$/.exec(path)?.[1];
  if (peer !== undefined) {
    if (subject != null && subject !== peer) throw new ValidationError([`${path} belongs to ${peer}, not ${subject}`]);
    return peer;
  }
  return subject ?? null;
}

export function isJournalPath(path: string): boolean {
  return /^journal\/\d{4}-\d{2}\.md$/.test(path);
}

/** §3.6: one agent's own view of one user, the pair `(subject, agent)`. */
export function relationshipPath(agentId: string): string {
  return `relationship/${agentId}.md`;
}

/** The agent a `relationship/<agent>.md` path speaks for, or null for any other path. */
export function relationshipAgent(path: string): string | null {
  return /^relationship\/(.+)\.md$/.exec(path)?.[1] ?? null;
}

/** `show` prepares each entry's text: escaped for a model, as it is for a file that is read back. */
export function renderEntries(path: string, entries: Entry[], show = (text: string) => text): string {
  const out = [EDITABLE_HEADER, `# ${title(path)}`];
  for (const kind of KINDS) {
    const group = entries.filter((e) => e.kind === kind);
    if (!group.length) continue;
    out.push("", `## ${HEADINGS[kind]}`);
    for (const e of group) out.push(bullet(e, show));
  }
  return `${out.join("\n")}\n`;
}

function bullet(e: Pick<Entry, "id" | "version" | "content">, show: (text: string) => string): string {
  return `- ${show(oneLine(e.content))} <!-- x:${e.id} v${e.version} -->`;
}

function title(path: string): string {
  if (path === "MEMORY.md") return "Memory";
  return path.replace(/^[^/]+\//, "").replace(/\.md$/, "");
}

export function parse(content: string): { lines: string[]; bullets: Bullet[]; stray: number[] } {
  const lines = content
    .replace(/\r\n?/g, "\n")
    .replace(/\n$/, "")
    .split("\n")
    .map((l) => l.replace(NOT_SAVED_NOTE, ""));
  const bullets: Bullet[] = [];
  const stray: number[] = [];
  let kind: Kind | null = "attribute";
  let heading = "";
  lines.forEach((raw, line) => {
    const text = raw.trim();
    if (!text || /^<!--.*-->$/.test(text) || /^#\s/.test(text)) return;
    const h = /^#{2,6}\s+(.+?)\s*#*$/.exec(text)?.[1];
    if (h !== undefined) {
      heading = h;
      kind = kindOf(heading);
      return;
    }
    const b = /^[-*+]\s+(.*)$/.exec(text)?.[1];
    if (b === undefined) {
      stray.push(line);
      return;
    }
    let body = b;
    const id = ID_NOTE.exec(body);
    if (id) body = body.slice(0, id.index);
    bullets.push({
      line,
      id: id?.[1] ?? null,
      version: id ? Number(id[2]) : undefined,
      content: body.trim(),
      kind,
      heading,
    });
  });
  return { lines, bullets, stray };
}

function kindOf(heading: string): Kind | null {
  const h = heading.trim().toLowerCase();
  for (const k of KINDS) {
    if (h === k || h === `${k}s` || h === HEADINGS[k].toLowerCase()) return k;
  }
  if (h === "state") return "state";
  return null;
}

export function defaultExpiry(now: Date): string {
  return new Date(now.getTime() + (FRESH_FOR_DAYS.state ?? 61) * DAY_MS).toISOString();
}

export function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]\s*/g, " ");
}

export function clean(text: string): string {
  return oneLine(text).replace(/--+>?/g, "-").replace(/>/g, "›");
}

export function pad(n: number): string {
  return String(n).padStart(2, "0");
}
