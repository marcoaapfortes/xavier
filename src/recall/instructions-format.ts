import { checkRules } from "../agent/rules.js";
import { dateFormatter, throughDay, ymd } from "../core/time.js";
import type { Entry, RecallResult } from "../core/types.js";
import { estimateTokens } from "../core/util.js";
import { AUTHORITY_RANK } from "../storage/entries.js";
import { noticed, type Aside } from "./association.js";
import type { Occasion } from "./instructions-queries.js";
import { staleLabel } from "./recall.js";

export interface Fitted {
  lines: string[];
  dynamic: boolean[];
  left: number;
}

/** Any tag-like text in stored content stays text: it cannot close the block or open a new one (I14). */
export function escapeMemory(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Authority first, then the most recent (§4.1). */
export function rank(entries: Entry[]): Entry[] {
  const whenOf = (e: Entry) => e.observedAt ?? e.createdAt;
  return [...entries].sort(
    (a, b) =>
      AUTHORITY_RANK[b.author] - AUTHORITY_RANK[a.author] ||
      whenOf(b).localeCompare(whenOf(a)) ||
      a.id.localeCompare(b.id),
  );
}

export function fit(
  entries: Entry[],
  budget: number,
  render: (e: Entry) => string,
  shown: Set<string>,
  isDynamic: (e: Entry) => boolean = () => false,
): Fitted {
  const out: Fitted = { lines: [], dynamic: [], left: 0 };
  let used = 0;
  for (const e of entries) {
    const text = render(e);
    const cost = estimateTokens(text) + 1;
    if (used + cost > budget) {
      out.left++;
      continue;
    }
    used += cost;
    shown.add(e.id);
    out.lines.push(text);
    out.dynamic.push(isDynamic(e));
  }
  return out;
}

export function section(out: string[], heading: string, fitted: Fitted, tools: boolean): void {
  if (!fitted.lines.length) return;
  out.push("", heading, ...fitted.lines);
  if (fitted.left) out.push(more(fitted.left, tools));
}

export function more(n: number, tools: boolean): string {
  return `- (${n} more not shown${tools ? "; use memory_search" : ""})`;
}

/** One bullet: the fact, what makes it time-bound or doubtful, and its id for edit, explain and forget. */
export function line(e: Entry, now: Date, tz: string): string {
  const notes: string[] = [];
  if (e.kind === "state" && e.expiresAt) notes.push(`until ${throughDay(e.expiresAt, tz)}`);
  if (e.kind === "commitment") {
    notes.push(e.ownerParty === "agent" ? "your promise" : "their commitment");
    if (e.dueAt) notes.push(`due ${throughDay(e.dueAt, tz)}`);
  }
  if (e.kind === "watch") notes.push(e.expiresAt ? `waiting, until ${throughDay(e.expiresAt, tz)}` : "waiting");
  if (e.kind === "goal") notes.push("goal");
  if (e.kind === "instruction" && !e.ruleConfirmed) notes.push("not a rule until the user confirms it");
  if (e.occasionTone === "never") notes.push("a hard date: never bring it up yourself");
  const stale = staleLabel(e, now, tz);
  if (stale) notes.push(stale);
  return `- ${escapeMemory(e.content)}${notes.length ? ` (${notes.join("; ")})` : ""} [${e.id}]`;
}

/** A search result as one line: fact, then where it lives and how it relates. */
export function resultLine(r: RecallResult): string {
  const label = r.kind === "digest" ? "summary" : undefined;
  const notes = [label, r.path, r.context, r.stale].filter((n): n is string => !!n).map(escapeMemory);
  const content = r.content
    .split("\n")
    .map((l) => l.replace(/^\s*[-*]\s+/, "").trim())
    .filter(Boolean)
    .join(" ");
  return `- ${escapeMemory(content)} (${notes.join("; ")}) [${r.id}]`;
}

export function today(now: Date, tz: string): string {
  return `${todayDate(now, tz)}, ${timeOfDay(now, tz)} in ${tz}`;
}

export function todayDate(now: Date, tz: string): string {
  const weekday = dateFormatter("en-US", { timeZone: tz, weekday: "long" }).format(now);
  return `Today is ${weekday} ${ymd(now, tz)}`;
}

export function timeOfDay(now: Date, tz: string): string {
  return dateFormatter("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
}

export function when(o: Occasion): string {
  const day = dateFormatter("en-US", { timeZone: "UTC", weekday: "long" }).format(new Date(`${o.date}T12:00:00Z`));
  const away = o.days === 0 ? "today" : o.days === 1 ? "tomorrow" : `in ${o.days} days`;
  return `${day} ${o.date}, ${away}`;
}

export function rulesBlock(rules: Entry[], aside: Aside): boolean {
  if (!rules.length) return false;
  const about = (e: Entry) => [e.content, ...Object.values(e.cues ?? {}).flat()].join(" ");
  const targets = aside.break
    ? [{ text: about(aside.break.entry), category: aside.break.entry.kind }]
    : aside.entries.length
      ? aside.entries.map((e) => ({ text: about(e), category: e.kind }))
      : [{ text: aside.note?.content ?? aside.thread?.content ?? "", category: "" }];
  const blocked = (t: { text: string; category: string }) =>
    checkRules(rules, { text: t.text, body: "", category: t.category, hint: null, origin: "implicit" }).blockedBy !==
    null;
  return targets.some(blocked);
}

export function asideText(aside: Aside, tools: boolean): string {
  if (aside.thread) {
    return `<aside>A question you saved but never asked (not a fact): ${escapeMemory(aside.thread.content)} [${aside.thread.id}]. Ask it only if it fits naturally.</aside>`;
  }
  if (aside.note) {
    return `<aside>A detail noticed earlier (not a fact, not asked about): ${escapeMemory(aside.note.content)} [${aside.note.id}]. Mention it in a few words only if it fits naturally.</aside>`;
  }
  const item = (e: Entry) => `${escapeMemory(e.content)} [${e.id}]`;
  if (aside.break) {
    const e = aside.break.entry;
    const last = (e.lastSeenAt ?? "").slice(0, 10);
    return `<aside>One of their habits has not happened when it usually does (not asked about): ${item(e)} — usually about every ${e.periodDays} days, last on ${last}, ${aside.break.days} days ago. Ask about it in a few words only if it fits naturally; do not assume the reason.</aside>`;
  }
  const one = aside.entries[0];
  if (!one) return "";
  if (!aside.bundled && noticed(one) && one.kind === "insight") {
    return `<aside>A connection between things they told you (not asked about, a guess): ${item(one)}. Share it only if it fits naturally, as a question.</aside>`;
  }
  if (tools && !aside.bundled && noticed(one)) {
    return `<aside>A habit they seem to have (not asked about): ${item(one)}. If it fits naturally, offer a reminder; if they say no, save that as an instruction.</aside>`;
  }
  if (!aside.bundled) {
    return `<aside>Related open item (not asked about): ${item(one)}. Mention it briefly only if it fits naturally.</aside>`;
  }
  return [
    "<aside>While they are at it, related open items (not asked about):",
    ...aside.entries.map((e) => `- ${item(e)}`),
    "Mention them briefly, together, only if it fits naturally.</aside>",
  ].join("\n");
}
