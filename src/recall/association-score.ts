import type { CueType, Cues, Entry } from "../core/types.js";

/** At most one aside per this many of the subject's turns. */
export const ASIDE_TURNS = 5;
/** An item shown this many times without changing stops surfacing as an aside. */
export const ASIDE_IGNORED = 2;

const THRESHOLD = 0.2;
export const BUNDLE = 3;
const PRIMING_TURNS = 5;
export const SESSION_TURNS = 50;
export const DEFAULT_SALIENCE = 0.5;
export const ASKED_SALIENCE = 0.6;
export const NOTE_SALIENCE = 0.45;
const PRIMING = 1.5;
const DECAY = 0.7;
export const INSIGHT_ASIDE_DAYS = 7;

const SENSITIVE =
  /(^|[^\p{L}])(died|dead|death|passed away|funeral|grie(f|ving)|cancer|diagnos\w*|hospital\w*|miscarriage|divorc\w*|broke up|break ?up|fired|laid off|depress\w*|suicid\w*|panic attack|abus\w*|morreu|faleceu|falecimento|velório|luto|câncer|diagnóstico|divórcio|demitid\w*|terminamos)(?![\p{L}])/iu;

export const STARTING =
  /(^|[^\p{L}])(going|heading|off to|on my way|about to|starting|doing|at the|stopping by|picking up|vou|indo|estou n[oa])(?![\p{L}])/iu;

export function isSensitive(text: string): boolean {
  return SENSITIVE.test(text);
}

/** A habit or an insight rather than an open loop: never bundled, worded differently. */
export function noticed(entry: Entry): boolean {
  return entry.trigger === "cue" && (entry.kind === "attribute" || entry.kind === "insight");
}

export function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function parseCues(raw: unknown): Cues | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const MAX_CUE_REGEXES = 1024;
const CUE_REGEX_CACHE = new Map<string, RegExp>();

interface CompiledCue {
  type: CueType;
  cue: string;
  re: RegExp;
}

export function scoreCues(
  cues: Cues | null,
  text: string,
  earlier: string[],
  salience: number,
  shown: number,
): { types: Set<CueType>; cues: Set<string>; score: number } | null {
  const compiled = compileCues(cues);
  if (!compiled.length) return null;
  const here = matchCues(compiled, text);
  if (!here.cues.size || here.types.size >= 2) return null;
  let primed = 1;
  for (let i = 0; i < earlier.length; i++) {
    const b = matchCues(compiled, earlier[i] ?? "");
    if (b.types.size >= 2) return null;
    if (i < PRIMING_TURNS && b.cues.size > 0) primed = PRIMING;
  }
  const score = (1 - 0.5 ** here.cues.size) * salience * DECAY ** shown * primed;
  return score >= THRESHOLD ? { ...here, score } : null;
}

function compileCues(cues: Cues | null): CompiledCue[] {
  const out: CompiledCue[] = [];
  for (const [type, list] of Object.entries(cues ?? {}) as [CueType, string[]][]) {
    for (const cue of list) {
      if (!cue) continue;
      out.push({ type, cue, re: cueRegex(cue) });
    }
  }
  return out;
}

function matchCues(cues: readonly CompiledCue[], text: string): { types: Set<CueType>; cues: Set<string> } {
  const types = new Set<CueType>();
  const matched = new Set<string>();
  for (const { type, cue, re } of cues) {
    if (re.test(text)) {
      if (!matched.has(cue)) types.add(type);
      matched.add(cue);
    }
  }
  return { types, cues: matched };
}

function cueRegex(cue: string): RegExp {
  const hit = CUE_REGEX_CACHE.get(cue);
  if (hit) {
    CUE_REGEX_CACHE.delete(cue);
    CUE_REGEX_CACHE.set(cue, hit);
    return hit;
  }
  const escaped = cue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}(s|es)?(?![\\p{L}\\p{N}])`, "u");
  if (CUE_REGEX_CACHE.size >= MAX_CUE_REGEXES) {
    const oldest = CUE_REGEX_CACHE.keys().next().value;
    if (oldest !== undefined) CUE_REGEX_CACHE.delete(oldest);
  }
  CUE_REGEX_CACHE.set(cue, re);
  return re;
}
