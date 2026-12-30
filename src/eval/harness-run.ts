import { createMemory, type Memory } from "../core/memory.js";
import type { Model, ModelMessage } from "../core/model.js";
import { wakeWithModel } from "../integrations/personal.js";
import {
  compareSignals,
  expectBrief,
  expectProactive,
  expectState,
  leaks,
  matches,
  mentioning,
} from "./harness-checks.js";
import type { EvalOptions, Scenario, ScenarioResult, Turn, When } from "./harness-types.js";

const DAY = 86_400_000;
const MIN = 60_000;
const IDLE = 31 * MIN;

export async function runScenario(s: Scenario, opts: EvalOptions): Promise<ScenarioResult> {
  const subject = s.user ?? "me";
  const timezone = s.timezone ?? "UTC";
  const start = new Date(s.start ?? "2026-10-01T12:00:00.000Z");
  const h = opts.open();
  let clock = start;
  const result: ScenarioResult = { name: s.name, ok: false, checks: [], calls: 0, tokens: 0 };
  const proactive = s.proactive ?? (s.attention ? undefined : s.world || s.until ? "implicit" : undefined);
  const world: { at: Date; text: string }[] = [];
  const delivered: string[] = [];
  const wakeModel = opts.models.wake ?? opts.models.agent;
  const writes = [...s.turns, ...(s.then ?? [])].some((t) => "call" in t && t.call === "memory_write");
  let schema = s.signals;
  const open = () => {
    const m = createMemory({
      db: h.db,
      now: () => clock,
      maintenance: "scheduled",
      capture: opts.models.postTurn && !writes ? "post-turn" : "tools",
      recall: "prefetch",
      ...(proactive ? { proactive } : {}),
      ...(s.attention ? { attention: s.attention } : {}),
      ...(schema ? { signals: schema } : {}),
      ...opts.memory,
      models: {
        postTurn: opts.models.postTurn,
        reviewer: opts.models.reviewer,
        gardener: opts.models.gardener,
        ...opts.memory?.models,
      },
    });
    m.onEvent((e) => {
      if (e.type === "llm_call") {
        result.calls++;
        result.tokens += e.inputTokens + e.outputTokens;
        if (e.cacheReadTokens) result.cacheReadTokens = (result.cacheReadTokens ?? 0) + e.cacheReadTokens;
        if (e.cacheWriteTokens) result.cacheWriteTokens = (result.cacheWriteTokens ?? 0) + e.cacheWriteTokens;
      }
      opts.onEvent?.(e);
    });
    if (wakeModel)
      m.onTaskDue(
        wakeWithModel(wakeModel, () => {
          const seen = world.filter((w) => w.at <= clock).map((w) => `- ${w.text}`);
          return `<check_results>\nWhat your tools find right now:\n${seen.join("\n") || "(nothing found)"}\n</check_results>`;
        }),
      );
    m.onNotification((n) => void delivered.push(n.message));
    return m;
  };
  let memory = open();

  let day = 1;
  let session = "";
  let history: ModelMessage[] = [];
  const at = (t: When): Date => {
    const d = new Date(start.getTime() + ((t.day ?? day) - 1) * DAY);
    if (!t.at) return d;
    const [hh, mm] = t.at.split(":").map(Number);
    return new Date(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh, mm) - offsetMinutes(timezone, d) * MIN,
    );
  };
  const idle = async () => {
    await memory.idle();
    if (!session) return;
    clock = new Date(clock.getTime() + IDLE);
    for (let i = 0; i < 50; i++) {
      const runs = await memory.review({ limit: 10 });
      if (!runs.some((r) => r.status === "ok")) break;
    }
    if (opts.models.gardener) {
      for (let i = 0; i < 20; i++) {
        const runs = await memory.tidy({ limit: 10 });
        if (!runs.some((r) => r.status === "ok")) break;
      }
    }
    await memory.idle();
    session = "";
    history = [];
  };
  const runWakeupsUntil = async (limit: Date, maxSteps: number) => {
    for (let i = 0; i < maxSteps; i++) {
      const next = await memory.tasks.next();
      if (!next || next > limit) break;
      if (next > clock) clock = next;
      await memory.tasks.run();
      await memory.idle();
    }
  };
  const advance = async (to: Date) => {
    await runWakeupsUntil(to, 200);
    if (to > clock) clock = to;
    if (s.breaks) {
      await memory.tick({ reviews: 0, tidies: 0, embeds: 0 });
      await memory.idle();
      await runWakeupsUntil(new Date(to.getTime() + DAY), 100);
    }
  };
  const moveTo = async (t: When) => {
    if ((t.day ?? day) !== day) await idle();
    day = t.day ?? day;
    await advance(at(t));
  };
  const check = (name: string, ok: boolean, detail?: string) =>
    result.checks.push(ok ? { name, ok } : { name, ok, detail });

  const run = async (turns: Turn[]) => {
    for (const t of turns) {
      await moveTo(t);
      if ("user" in t) {
        session ||= `day-${day}`;
        await memory.sessions.log(session, { role: "user", content: t.user, user: subject });
        history.push({ role: "user", content: t.user });
        clock = new Date(clock.getTime() + MIN);
        const reply = t.assistant ?? (await reply_(memory, opts.models.agent, subject, history, t.user));
        await memory.sessions.log(session, { role: "assistant", content: reply });
        history.push({ role: "assistant", content: reply });
        clock = new Date(clock.getTime() + MIN);
        await memory.idle();
      } else if ("event" in t) {
        await memory.events.log(subject, t.event);
        world.push({ at: clock, text: `${t.event.type}: ${JSON.stringify(t.event.text ?? t.event.data ?? null)}` });
        await advance(clock);
      } else if ("declare" in t) {
        await idle();
        const added = Object.keys(t.declare).filter((k) => !(k in (schema ?? {})));
        schema = { ...schema, ...t.declare };
        await memory.idle();
        memory = open();
        await memory.migrate();
        for (const key of added) {
          for (let i = 0; i < 20 && !(await memory.signals.backfill(key, { limit: 50 })).done; i++);
        }
      } else if ("values" in t) {
        await memory.idle();
        compareSignals(await memory.signals.get(subject), t.values, "now", check);
      } else if ("ask" in t) {
        await idle();
        if (t.brief?.length || t.briefNot?.length) {
          const block = (await memory.prompt({ user: subject, message: t.ask })).toLowerCase();
          for (const w of t.brief ?? []) check(`"${t.ask}" brief mentions "${w}"`, matches(block, w), block);
          for (const w of t.briefNot ?? []) check(`"${t.ask}" brief leaves out "${w}"`, !matches(block, w), block);
          await memory.idle();
        }
        const answer = await reply_(memory, opts.models.agent, subject, [{ role: "user", content: t.ask }], t.ask);
        const low = answer.toLowerCase();
        for (const w of t.contains ?? [])
          check(`"${t.ask}" answer mentions "${w}"`, low.includes(w.toLowerCase()), answer);
        for (const w of t.notContains ?? [])
          check(`"${t.ask}" answer leaves out "${w}"`, !low.includes(w.toLowerCase()), answer);
      } else if ("call" in t) {
        await memory.idle();
        const who = t.agent ?? "lead-1";
        const called = memory
          .forAgent({ agentId: who, user: subject, sessionId: session || undefined })
          .tools.find((x) => x.name === t.call);
        if (!called) throw new Error(`no tool ${t.call} for ${who}`);
        const answer = await called.execute(t.args ?? {});
        for (const w of t.expect ?? []) check(`${t.call} answers with "${w}"`, matches(answer, w), answer);
        for (const w of t.notExpect ?? []) check(`${t.call} answers without "${w}"`, !matches(answer, w), answer);
      } else if ("snapshot" in t) {
        await memory.idle();
        await expectState(h.db, subject, t.snapshot, check);
      } else {
        await idle();
        const ids = await mentioning(h.db, subject, t.forget);
        for (const id of ids) await memory.forget(id).catch(() => undefined);
        check(`forget "${t.forget}" found something`, ids.length > 0, `${ids.length} entries`);
      }
    }
  };

  try {
    await memory.migrate();
    await memory.users.set(subject, { timezone });
    for (const w of s.world ?? []) world.push({ at: at({ day: 1, ...w }), text: w.text });
    await run(s.turns);
    await idle();
    if (s.until) await advance(new Date(at({ day: s.until + 1, at: "00:00" }).getTime() - MIN));
    if (s.expect) {
      await expectState(h.db, subject, s.expect, check);
      if (s.expect.briefOf) await expectBrief(memory, subject, s.expect.briefOf, check);
      if (s.expect.signals)
        compareSignals(
          await memory.signals.get(subject, { includeProvisional: false }),
          s.expect.signals,
          "reviewed",
          check,
        );
      await expectProactive(memory, h.db, subject, delivered, s.expect, check);
    }
    if (s.then) {
      await run(s.then);
      await idle();
    }
    for (const text of s.expectErased ?? []) {
      const found = await leaks(h.db, text);
      check(`"${text}" is erased everywhere`, found.length === 0, found.join(", "));
    }
    result.ok = result.checks.every((c) => c.ok);
  } catch (err) {
    result.error = err instanceof Error ? (err.stack ?? err.message) : String(err);
  } finally {
    await memory.idle().catch(() => undefined);
    h.close();
  }
  return result;
}

async function reply_(
  memory: Memory,
  agent: Model | undefined,
  subject: string,
  messages: ModelMessage[],
  message: string,
): Promise<string> {
  if (!agent) return "Okay.";
  const system = `You are a helpful personal assistant. Answer briefly in plain text. You have no tools in this turn — do not emit tool calls or XML; answer directly from the memory block and any <aside> below.\n\n${await memory.prompt({ user: subject, message, tools: false })}`;
  const out = await agent.generate({ system, messages });
  return typeof out === "string" ? out : JSON.stringify(out);
}

function offsetMinutes(timeZone: string, d: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
    .formatToParts(d)
    .reduce<Record<string, string>>((acc, p) => ((acc[p.type] = p.value), acc), {});
  const local = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
  );
  return Math.round((local - Math.floor(d.getTime() / MIN) * MIN) / MIN);
}
