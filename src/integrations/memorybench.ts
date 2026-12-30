import type { SqlDriver } from "../storage/driver.js";
import type { Embedder } from "../recall/embed.js";
import { createMemory, type Memory } from "../core/memory.js";
import type { Model } from "../core/model.js";
import type { RecallResult } from "../core/types.js";

export interface BenchMessage {
  role: "user" | "assistant";
  content: string;
  timestamp?: string;
  speaker?: string;
}

export interface BenchSession {
  sessionId: string;
  messages: BenchMessage[];
  metadata?: Record<string, unknown>;
}

export interface MemoryBenchOptions {
  /** A fresh, empty database for one container. */
  open(): { db: SqlDriver; close?(): void };
  /** The reviewer extracts facts from each session; the gardener tidies afterwards (optional). */
  models: { reviewer: Model; gardener?: Model };
  /** An embedding model adds vector search (§4.2); entries are embedded before any question. */
  embed?: Embedder;
  /** Memory results per search. Default 10. */
  k?: number;
  /** Raw transcript excerpts added after the memory results. Default 5. */
  messages?: number;
}

/** What a search returns: one line per result, with its date. */
export interface BenchResult {
  source: RecallResult["source"];
  kind: string;
  content: string;
  date: string;
  context: string | null;
  score: number;
}

interface Container {
  memory: Memory;
  close?: () => void;
  clock: Date;
  subjects: string[];
  tags: number;
}

const EPOCH = new Date("2000-01-01T00:00:00Z");
const SUBJECT = "user";

export function memoryBenchProvider(opts: MemoryBenchOptions) {
  const pending = new Map<string, BenchSession[]>();
  const containers = new Map<string, Container>();
  const built = new Map<string, Promise<{ container: Container; failed: Set<string> }>>();

  const build = async (sessions: BenchSession[]) => {
    const opened = opts.open();
    const speakers = [
      ...new Set(sessions.flatMap((s) => s.messages.map((m) => m.speaker).filter((n): n is string => !!n))),
    ];
    const subjects = speakers.length > 1 ? speakers : [SUBJECT];
    const c: Container = { memory: null as never, close: () => opened.close?.(), clock: EPOCH, subjects, tags: 0 };
    c.memory = createMemory({
      db: opened.db,
      now: () => c.clock,
      maintenance: "scheduled",
      models: { reviewer: opts.models.reviewer, ...(opts.models.gardener ? { gardener: opts.models.gardener } : {}) },
      ...(opts.embed ? { embed: opts.embed } : {}),
    });
    await c.memory.migrate();
    for (const session of sessions) {
      const start = benchDate(session.metadata?.date) ?? benchDate(session.metadata?.formattedDate);
      for (const subject of subjects) {
        const id = subjects.length > 1 ? `${session.sessionId}#${subject}` : session.sessionId;
        for (const m of session.messages) {
          const at = benchDate(m.timestamp) ?? start ?? c.clock;
          if (at > c.clock) c.clock = at;
          await c.memory.sessions.log(id, {
            user: subject,
            role: subjects.length > 1 ? (m.speaker === subject ? "user" : "assistant") : m.role,
            content: m.speaker ? `${m.speaker}: ${m.content}` : m.content,
            at: at.toISOString(),
          });
        }
        await c.memory.sessions.end(id);
      }
    }
    const last = new Map<string, string>();
    for (;;) {
      const runs = await c.memory.review({ limit: 10 });
      for (const r of runs) last.set(r.sessionId, r.status);
      if (!runs.some((r) => r.status === "ok")) break;
    }
    if (opts.models.gardener) for (let i = 0; i < 5 && (await c.memory.tidy({ limit: 10 })).length; i++);
    if (opts.embed) while ((await c.memory.tick({ reviews: 0, tidies: 0, tasks: 0, embeds: 1000 })).embedded > 0);
    const failed = new Set(
      [...last]
        .filter(([, status]) => status !== "ok" && status !== "skipped")
        .map(([id]) => id.replace(/#[^#]*$/, "")),
    );
    return { container: c, failed };
  };

  return {
    name: "xavier",
    concurrency: { default: 10, ingest: 4 },
    initialize(config?: { apiKey?: string; [key: string]: unknown }): Promise<void> {
      return config ? Promise.resolve() : Promise.resolve();
    },

    ingest(sessions: BenchSession[], options: { containerTag: string }): Promise<{ documentIds: string[] }> {
      const list = pending.get(options.containerTag) ?? [];
      list.push(...sessions);
      pending.set(options.containerTag, list);
      return Promise.resolve({ documentIds: sessions.map((s) => `${options.containerTag}:${s.sessionId}`) });
    },

    async awaitIndexing(
      result: { documentIds: string[] },
      containerTag: string,
      onProgress?: (p: { completedIds: string[]; failedIds: string[]; total: number }) => void,
    ): Promise<void> {
      const sessions = pending.get(containerTag) ?? [];
      pending.delete(containerTag);
      const key = JSON.stringify(sessions);
      let job = built.get(key);
      if (!job) built.set(key, (job = build(sessions)));
      const { container, failed } = await job;
      if (!containers.has(containerTag)) container.tags++;
      containers.set(containerTag, container);
      const failedIds = result.documentIds.filter((id) => failed.has(id.slice(containerTag.length + 1)));
      onProgress?.({
        completedIds: result.documentIds.filter((id) => !failedIds.includes(id)),
        failedIds,
        total: result.documentIds.length,
      });
    },

    async search(query: string, options: { containerTag: string; limit?: number }): Promise<BenchResult[]> {
      const c = containers.get(options.containerTag);
      if (!c) return [];
      const k = options.limit ?? opts.k ?? 10;
      const named = c.subjects.length > 1;
      const without = (name: string) =>
        query
          .replace(new RegExp(`\\b${name.replace(/[^\p{L}\p{N}]/gu, "")}('s)?\\b`, "giu"), "")
          .replace(/\s+/g, " ")
          .trim();
      const facts = (
        await Promise.all(
          c.subjects.map(async (subject) =>
            (
              await c.memory.recall(named ? without(subject) || query : query, { user: subject, k, budget: 4000 })
            ).map((r) => ({
              ...r,
              content: named ? `${subject}: ${r.content}` : r.content,
            })),
          ),
        )
      )
        .flat()
        .sort((a, b) => b.score - a.score)
        .slice(0, k);
      const primarySubject = c.subjects[0] ?? SUBJECT;
      const raw =
        opts.messages === 0
          ? []
          : await c.memory.recall(query, {
              user: primarySubject,
              scope: "messages",
              k: opts.messages ?? 5,
              budget: 2000,
            });
      return [...facts, ...raw].map((r) => ({
        source: r.source,
        kind: r.kind,
        content: named && r.source === "message" ? r.content.replace(/^(user|assistant): /, "") : r.content,
        date: r.observedAt.slice(0, 10),
        context: r.context,
        score: r.score,
      }));
    },

    async clear(containerTag: string): Promise<void> {
      pending.delete(containerTag);
      const c = containers.get(containerTag);
      if (!c) return;
      containers.delete(containerTag);
      if (--c.tags > 0) return;
      for (const [key, job] of built) if ((await job).container === c) built.delete(key);
      c.close?.();
    },

    prompts: {
      answerPrompt(question: string, context: unknown[], questionDate?: string): string {
        const lines = (context as BenchResult[]).map(
          (r) =>
            `- [${r.date}] ${r.source === "message" ? "(said) " : ""}${r.content}${r.context ? ` (${r.context})` : ""}`,
        );
        return [
          "Answer the question from these memories about a conversation. Each has the date it was said or happened.",
          questionDate ? `Today is ${questionDate}. Resolve relative dates against each memory's own date.` : "",
          "",
          ...lines,
          "",
          `Question: ${question}`,
          "Answer in a few words. When the question asks what is likely, infer it from the memories. Only when nothing in them bears on the question, answer that you do not know.",
        ]
          .filter((l, i) => l !== "" || i > 1)
          .join("\n");
      },
    },
  };
}

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/** ISO dates, plus LoCoMo's "1:56 pm on 8 May, 2023" and LongMemEval's "2023/05/20 (Sat) 02:21". */
export function benchDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const locomo = /(\d{1,2}):(\d{2})\s*(am|pm)\s+on\s+(\d{1,2})\s+([a-z]+),?\s+(\d{4})/i.exec(value);
  if (locomo) {
    const [, h, min, ampm, day, monthName, year] = locomo;
    if (h && min && ampm && day && monthName && year) {
      const month = MONTHS.indexOf(monthName.toLowerCase());
      if (month >= 0) {
        const hour = (Number(h) % 12) + (ampm.toLowerCase() === "pm" ? 12 : 0);
        return new Date(Date.UTC(Number(year), month, Number(day), hour, Number(min)));
      }
    }
  }
  const slash = /^(\d{4})\/(\d{2})\/(\d{2})(?:\s*\([A-Za-z]+\))?(?:\s+(\d{2}):(\d{2}))?/.exec(value);
  if (slash)
    return new Date(
      Date.UTC(Number(slash[1]), Number(slash[2]) - 1, Number(slash[3]), Number(slash[4] ?? 0), Number(slash[5] ?? 0)),
    );
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t);
}
