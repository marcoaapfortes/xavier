import { ValidationError } from "../core/errors.js";
import type { CompiledSignal, SignalDef, SignalSchema, SignalType, StandardSchema } from "./signals-types.js";

const KEY = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/;
const MAX_STRING_CHARS = 200;
const MAX_LIST_ITEMS = 20;

export function compileSignalSchema(schema: SignalSchema | undefined): Map<string, CompiledSignal> {
  const defs = new Map<string, CompiledSignal>();
  const issues: string[] = [];
  for (const [key, def] of Object.entries(schema ?? {})) {
    if (!KEY.test(key)) issues.push(`signal key ${JSON.stringify(key)}: lowercase and dotted, like dog.breed`);
    else {
      const c = compile(key, def);
      if (typeof c === "string") issues.push(c);
      else defs.set(key, c);
    }
  }
  if (issues.length) throw new ValidationError(issues);
  return defs;
}

function isStandard(d: unknown): d is StandardSchema {
  if (typeof d !== "object" || d === null || !("~standard" in d)) return false;
  const std = (d as { "~standard"?: unknown })["~standard"];
  return typeof std === "object" && std !== null && typeof (std as { validate?: unknown }).validate === "function";
}

function compile(key: string, def: SignalDef): CompiledSignal | string {
  if (typeof def === "string") return typed(key, def, undefined, undefined);
  if (Array.isArray(def)) return typed(key, "enum", def as readonly string[], undefined);
  if (isStandard(def)) return standard(key, def, describedBy(def));
  const d = def as { type?: unknown; values?: unknown; about?: unknown; schema?: unknown };
  const about = typeof d.about === "string" ? d.about : undefined;
  if (d.schema !== undefined) {
    if (!isStandard(d.schema)) return `signal ${key}: schema is not a Standard Schema validator`;
    return standard(key, d.schema, about ?? describedBy(d.schema));
  }
  if (
    d.values !== undefined &&
    (!Array.isArray(d.values) || !d.values.length || d.values.some((v) => typeof v !== "string"))
  ) {
    return `signal ${key}: values is a list of strings`;
  }
  if (d.type === undefined && d.values) return typed(key, "enum", d.values as string[], about);
  if (!["string", "number", "boolean", "date", "list"].includes(d.type as string)) {
    return `signal ${key}: type is string, number, boolean, date or list, or give values or a Standard Schema`;
  }
  return typed(key, d.type as SignalType | "list", d.values as string[] | undefined, about);
}

function describedBy(s: StandardSchema): string {
  const o = s as unknown as { description?: unknown; options?: unknown };
  const parts: string[] = [];
  if (Array.isArray(o.options) && o.options.every((v) => typeof v === "string"))
    parts.push(`one of ${o.options.join(", ")}`);
  else parts.push(`checked by the app's ${s["~standard"].vendor} schema`);
  if (typeof o.description === "string") parts.push(o.description);
  return parts.join(" — ");
}

function standard(key: string, s: StandardSchema, describe: string): CompiledSignal {
  return {
    key,
    describe,
    async check(value) {
      const r = await s["~standard"].validate(value);
      if (r.issues) return { issue: `${key}: ${r.issues.map((i) => i.message).join("; ") || "invalid value"}` };
      return { value: r.value };
    },
  };
}

function typed(
  key: string,
  type: SignalType | "list" | "enum",
  values: readonly string[] | undefined,
  about: string | undefined,
): CompiledSignal {
  const allowed = values ? new Map(values.map((v) => [norm(v), v])) : null;
  const pick = (v: unknown): string | null => {
    if (typeof v !== "string" && typeof v !== "number") return null;
    const s = String(v).trim();
    if (!s || s.length > MAX_STRING_CHARS) return null;
    return allowed ? (allowed.get(norm(s)) ?? null) : s;
  };
  const valueList = values ? values.join(", ") : "";
  const shape =
    type === "enum"
      ? `one of ${valueList}`
      : type === "list"
        ? `a list${values ? ` of ${valueList}` : " of short strings"}`
        : type === "date"
          ? "a date, YYYY-MM-DD"
          : type === "string" && values
            ? `one of ${valueList}`
            : `a ${type}`;
  return {
    key,
    describe: about ? `${shape} — ${about}` : shape,
    check(value) {
      const bad = { issue: `${key} is ${shape}; got ${JSON.stringify(value)}` };
      switch (type) {
        case "number": {
          const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
          return Promise.resolve(typeof n === "number" && Number.isFinite(n) ? { value: n } : bad);
        }
        case "boolean":
          if (typeof value === "boolean") return Promise.resolve({ value });
          if (value === "true" || value === "false") return Promise.resolve({ value: value === "true" });
          return Promise.resolve(bad);
        case "date": {
          const s = typeof value === "string" ? value.trim() : "";
          return Promise.resolve(
            /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) ? { value: s } : bad,
          );
        }
        case "list": {
          const items = Array.isArray(value) ? value : [value];
          if (items.length > MAX_LIST_ITEMS) return Promise.resolve(bad);
          const out = items.map(pick);
          return Promise.resolve(out.some((v) => v === null) ? bad : { value: [...new Set(out as string[])] });
        }
        case "string":
        case "enum": {
          const v = pick(value);
          return Promise.resolve(v === null ? bad : { value: v });
        }
      }
    },
  };
}

function norm(s: string): string {
  return s
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}
