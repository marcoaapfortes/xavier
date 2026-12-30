import type { JobRow } from "../proactive/jobs.js";
import type { Entry } from "../core/types.js";

/** Words too common to tell texts apart; search skips them too. */
export const STOP_WORDS = new Set(
  `a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its
  just let me my no not of off on or our out so some than that the their them then there these they this to too up us
  was we were what when where which while who why will with would you your yours about after again all also any back
  before being both each few more most other own same should still such only over under very via any get got new now
  waiting wait waits waited check checks checking search tell know let lets see look looking user users com www http https`.split(
    /\s+/,
  ),
);

/** Lowercase content words, crudely stemmed: what the gate compares without a model. */
export function keywords(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 3 || STOP_WORDS.has(raw) || /^\d+$/.test(raw)) continue;
    out.add(stem(raw));
  }
  return out;
}

function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && w.endsWith("ied")) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("es") && /(sh|ch|x|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

export function overlap(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n;
}

/** What a job is about, for rules, "already known" and push matching. */
export function jobWords(job: Pick<JobRow, "text" | "body" | "category" | "hint">): Set<string> {
  return keywords([job.text, job.body, job.category, job.hint?.tool ?? "", job.hint?.query ?? ""].join(" "));
}

const NEGATIVE = /\b(never|don'?t|do not|stop|no more|no)\b/;
const ABOUT_MESSAGES =
  /\b(tell|telling|remind|reminding|reminders?|notify|notifying|notifications?|message|messaging|messages|ping|pinging|track|tracking|bother|bothering|alert|alerts|updates?|follow ?ups?|proactive|proactively|watch|watching)\b/;
const UNLESS_ASKED = /\bunless (i|we) (ask|say|request)/;
const NEVER_WAKE = /\b(never|don'?t|do not)\b[^.]*\bwake\b/;
const RULE_FILLER = new Set(
  [
    "never",
    "don",
    "dont",
    "stop",
    "more",
    "unless",
    "ask",
    "say",
    "request",
    "about",
    "anything",
    "everything",
    "stuff",
    "thing",
    "please",
    "again",
    "ever",
    "proactive",
    "proactively",
    "follow",
    "followup",
    "wake",
  ].concat(
    [
      "tell",
      "remind",
      "reminder",
      "notify",
      "notification",
      "message",
      "ping",
      "track",
      "bother",
      "alert",
      "update",
      "watch",
    ].map(stem),
  ),
);

export interface RuleCheck {
  /** A rule that rules this job's messages out. */
  blockedBy: Entry | null;
  /** "Never wake me": nothing skips delivery hours. */
  noCritical: boolean;
}

/**
 * Checks the user's binding rules against a job, in code (§3.7 gate step 2). A rule blocks
 * when it says not to message, remind or track, and either names no topic (it covers
 * everything) or shares a word with the job's text, body, category or hint. "Unless I ask"
 * limits a rule to implicit jobs. English phrasing only for now.
 */
export function checkRules(
  rules: Entry[],
  job: Pick<JobRow, "text" | "body" | "category" | "hint" | "origin">,
): RuleCheck {
  const words = jobWords(job);
  let blockedBy: Entry | null = null;
  for (const rule of rules) {
    const text = rule.content.toLowerCase();
    if (!NEGATIVE.test(text) || !ABOUT_MESSAGES.test(text)) continue;
    if (UNLESS_ASKED.test(text) && job.origin === "explicit") continue;
    const topic = [...keywords(text)].filter((w) => !RULE_FILLER.has(w));
    if (!topic.length || topic.some((w) => words.has(w))) blockedBy ??= rule;
  }
  return { blockedBy, noCritical: neverWake(rules) };
}

/** Whether a rule like "never wake me up" holds even what is urgent or on time. */
export function neverWake(rules: Entry[]): boolean {
  return rules.some((r) => NEVER_WAKE.test(r.content.toLowerCase()));
}
