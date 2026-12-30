import { ValidationError, XavierError } from "../core/errors.js";
import type { ModelMessage } from "../core/model.js";
import { resolveDate } from "../core/time.js";
import { CUE_TYPES, type Cues } from "../core/types.js";

export const DAY_MS = 86_400_000;

export const VERSION_SCHEMA = { type: "integer", description: "The version shown next to the id." } as const;

export const CUES_SCHEMA = {
  type: "object",
  description: "What should bring it back to mind, lowercase, with synonyms. At most 12 in all.",
  properties: Object.fromEntries(CUE_TYPES.map((t) => [t, { type: "array", items: { type: "string" } }])),
} as const;

export function opLabel(index: number, o: Record<string, unknown>): string {
  const op = typeof o.op === "string" ? o.op : "?";
  const id = typeof o.id === "string" ? ` ${o.id}` : "";
  return `op ${index + 1} (${op}${id})`;
}

export function labelled(issues: string[][], labels: string[]): string[] {
  return issues.flatMap((items, i) => items.map((issue) => `${labels[i] ?? `op ${i + 1}`}: ${issue}`));
}

export function pushRepair(messages: ModelMessage[], output: unknown, issues: string[]): void {
  messages.push(
    { role: "assistant", content: typeof output === "string" ? output : JSON.stringify(output) },
    {
      role: "user",
      content: `Nothing was saved. These operations are invalid:\n${issues.map((i) => `- ${i}`).join("\n")}\n\nReturn the whole list again, corrected. Leave out an operation you cannot fix.`,
    },
  );
}

export function parseOutput(output: unknown): Record<string, unknown>[] | string {
  let value = output;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return 'the output is not JSON; return {"ops": [...]}';
    }
  }
  const items = Array.isArray(value) ? value : (value as { ops?: unknown } | null)?.ops;
  if (!Array.isArray(items)) return 'the output has no "ops" list';
  const bad = items.findIndex((o) => typeof o !== "object" || o === null || Array.isArray(o));
  if (bad >= 0) return `op ${bad + 1} is not an object`;
  return items as Record<string, unknown>[];
}

export function collectOpIssues(issues: string[], label: string, err: unknown): void {
  if (!(err instanceof XavierError)) throw err;
  const items = err instanceof ValidationError ? err.issues : [err.message];
  for (const issue of items) issues.push(`${label}: ${issue}`);
}

export function str(o: Record<string, unknown>, key: string, required: true): string;
export function str(o: Record<string, unknown>, key: string, required?: false): string | undefined;
export function str(o: Record<string, unknown>, key: string, required = false): string | undefined {
  const v = o[key];
  if (v === undefined || v === null || v === "") {
    if (required) throw new ValidationError([`${key} is required`]);
    return undefined;
  }
  if (typeof v !== "string") throw new ValidationError([`${key} must be a string`]);
  return v;
}

export function oneOf<T extends string>(
  o: Record<string, unknown>,
  key: string,
  values: readonly T[],
  required: true,
): T;
export function oneOf<T extends string>(
  o: Record<string, unknown>,
  key: string,
  values: readonly T[],
  required?: false,
): T | undefined;
export function oneOf<T extends string>(
  o: Record<string, unknown>,
  key: string,
  values: readonly T[],
  required = false,
): T | undefined {
  const v = required ? str(o, key, true) : str(o, key);
  if (v === undefined) return undefined;
  if (!values.includes(v as T)) throw new ValidationError([`${key} must be one of: ${values.join(", ")}`]);
  return v as T;
}

export function list(o: Record<string, unknown>, key: string): string[] {
  const v = o[key];
  if (typeof v === "string" && v.trim()) return [v.trim()];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
    throw new ValidationError([`${key} must be a list of strings`]);
  return v as string[];
}

export function version(o: Record<string, unknown>): number {
  const v = o.version;
  const n = typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v;
  if (typeof n !== "number" || !Number.isInteger(n))
    throw new ValidationError(["version is required: the one shown next to the id"]);
  return n;
}

export function date(o: Record<string, unknown>, key: string, tz: string, resolve = resolveDate): string | undefined {
  const v = str(o, key);
  if (v === undefined) return undefined;
  const iso = resolve(v, tz);
  if (!iso) throw new ValidationError([`${key} is not a date; use YYYY-MM-DD`]);
  return iso;
}

export function cues(o: Record<string, unknown>): Cues {
  const v = o.cues;
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new ValidationError([`cues is an object of lists: ${CUE_TYPES.join(", ")}`]);
  return v;
}

export function rowString(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  return "";
}

export function stripEmptySignals(system: string, hasSignals: boolean): string {
  return hasSignals ? system : system.replace(/\n\n## Signal schema\nnone declared$/, "");
}
