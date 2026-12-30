import { nextOccurrence, ymd } from "../core/time.js";
import { escapeMemory } from "../recall/instructions.js";
import { BACKOFF_HOURS, FOLLOWUP_DAYS, nextScheduled, occasionTime, type JobRow } from "./jobs.js";
import { WAKE_STATUSES, type AppEvent, type DueTask, type TaskResult } from "./wakeups-types.js";

const MAX_MESSAGE_CHARS = 2000;
const MAX_PAYLOAD_CHARS = 4000;
const MAX_ACTIONS = 4;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const KIND_LABEL: Record<string, string> = {
  watch: "Watch: the user is waiting for",
  routine: "Routine: do this",
  reminder: "Reminder: the user committed to",
  promise: "Promise: you told the user you would",
  occasion: "Occasion",
};

export function followupDays(sent: number): number {
  return FOLLOWUP_DAYS[Math.min(Math.max(sent - 1, 0), FOLLOWUP_DAYS.length - 1)] ?? 3;
}

export function nextAfterFire(job: JobRow, now: Date, tz: string): { at: string; watermark?: string } | null {
  switch (job.kind) {
    case "reminder":
      return { at: new Date(now.getTime() + followupDays(job.alertsSent + 1) * DAY_MS).toISOString() };
    case "occasion":
      return nextOccasion(job, now, tz);
    case "promise":
      return null;
    case "watch":
    case "routine": {
      if (job.schedule.type === "backoff")
        return { at: new Date(now.getTime() + (BACKOFF_HOURS[0] ?? 1) * HOUR_MS).toISOString() };
      const at = nextScheduled(job.schedule, now, tz);
      return at ? { at } : null;
    }
  }
}

export function nextAfterNoChange(
  job: JobRow,
  now: Date,
  tz: string,
): { at: string; backoff: number; watermark?: string } | null {
  switch (job.kind) {
    case "reminder":
      return { at: new Date(now.getTime() + DAY_MS).toISOString(), backoff: job.backoff };
    case "occasion": {
      const n = nextOccasion(job, now, tz);
      return { ...n, backoff: 0 };
    }
    case "promise":
      return job.checks + 1 > job.maxFollowups
        ? null
        : { at: new Date(now.getTime() + DAY_MS).toISOString(), backoff: job.backoff };
    case "watch":
    case "routine": {
      if (job.schedule.type === "backoff") {
        const step = Math.min(job.backoff + 1, BACKOFF_HOURS.length - 1);
        return { at: new Date(now.getTime() + (BACKOFF_HOURS[step] ?? 24) * HOUR_MS).toISOString(), backoff: step };
      }
      const at = nextScheduled(job.schedule, now, tz);
      return at ? { at, backoff: job.backoff } : null;
    }
  }
}

function nextOccasion(job: JobRow, now: Date, tz: string): { at: string; watermark: string } {
  const md = job.recursOn ?? "01-01";
  const noted = nextOccurrence(md, new Date(now.getTime() - DAY_MS), tz).date;
  return { at: occasionTime(md, noted, now, tz), watermark: noted };
}

export function wakePrompt(
  job: JobRow,
  o: { followup: DueTask["followup"]; event: AppEvent | null; probe: unknown; brief: string; tz: string },
): string {
  const lines = [
    "<job>",
    `${KIND_LABEL[job.kind] ?? job.kind}: ${escapeMemory(job.text)} [${job.id}]`,
    `Instruction: ${escapeMemory(job.body)}`,
    `Origin: ${job.origin === "explicit" ? "the user asked for this" : "inferred, the user did not ask"}`,
  ];
  if (job.hint)
    lines.push(
      `How to check: ${escapeMemory(job.hint.tool)}${job.hint.query ? ` ${escapeMemory(job.hint.query)}` : ""}`,
    );
  if (job.watermark) lines.push(`Watermark (already seen up to): ${escapeMemory(job.watermark)}`);
  if (job.lastResult) lines.push(`Last result: ${escapeMemory(job.lastResult)}`);
  lines.push(
    `Checks so far: ${job.checks}. Started ${job.createdAt.slice(0, 10)}.${job.expiresAt ? ` Ends ${ymd(job.expiresAt, o.tz)}.` : ""}`,
  );
  if (job.deadlineAt) lines.push(`Deadline: ${job.deadlineAt}`);
  if (o.followup) {
    lines.push(
      `This is follow-up ${o.followup.number} of ${o.followup.of}.${o.followup.last ? " It is the last one: say so." : ""}`,
    );
  } else if (job.origin === "implicit" && job.alertsSent === 0) {
    lines.push("This would be its first message: say briefly why you were watching.");
  }
  lines.push("</job>");
  if (o.event)
    lines.push(
      "<event>",
      escapeMemory(capJson({ id: o.event.id, type: o.event.type, data: o.event.data, at: o.event.at })),
      "</event>",
    );
  if (o.probe != null) lines.push("<probe_data>", escapeMemory(capJson(o.probe)), "</probe_data>");
  lines.push(
    o.brief.trimEnd(),
    'Return JSON: {"status": "no_change" | "fired" | "resolved", "watermark"?, "summary"?, "message"?, "eventKey"?, "actions"?: [{"label", "payload"?}]}.',
  );
  return `${lines.join("\n")}\n`;
}

function capJson(value: unknown): string {
  const json = JSON.stringify(value);
  return json.length > MAX_PAYLOAD_CHARS ? `${json.slice(0, MAX_PAYLOAD_CHARS)}…` : json;
}

export function validateResult(raw: unknown): string[] {
  const issues: string[] = [];
  if (!raw || typeof raw !== "object") return ["the result is not an object"];
  const r = raw as Record<string, unknown>;
  if (typeof r.status !== "string" || !WAKE_STATUSES.includes(r.status as TaskResult["status"])) {
    issues.push(`status must be ${WAKE_STATUSES.join(", ")}`);
  }
  if (r.status === "fired" && !(typeof r.message === "string" && r.message.trim())) {
    issues.push("fired needs a message");
  }
  if (r.message !== undefined && (typeof r.message !== "string" || r.message.length > MAX_MESSAGE_CHARS)) {
    issues.push(`message is text of at most ${MAX_MESSAGE_CHARS} characters`);
  }
  for (const k of ["watermark", "summary", "eventKey"] as const) {
    if (r[k] !== undefined && typeof r[k] !== "string") issues.push(`${k} is text`);
  }
  if (r.actions !== undefined) {
    if (
      !Array.isArray(r.actions) ||
      r.actions.length > MAX_ACTIONS ||
      r.actions.some((a: unknown) => {
        if (!a || typeof a !== "object") return true;
        const label = (a as Record<string, unknown>).label;
        return typeof label !== "string" || !label.trim();
      })
    ) {
      issues.push(`actions is a list of at most ${MAX_ACTIONS} {label, payload?}`);
    }
  }
  return issues;
}
