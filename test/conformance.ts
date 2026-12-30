/**
 * The adapter conformance suite (§10 step 1). Every host adapter runs the same tests:
 * the driver contract, migrations, CAS, entries, recall and erasure.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guard, CLEAR_GUARDS } from "../src/storage/cas.js";
import {
  AuthorityError,
  ConflictError,
  DuplicateError,
  FORGOTTEN,
  NotFoundError,
  SCHEMA_VERSION,
  SchemaError,
  ValidationError,
  createMemory,
  migrate,
  mockModel,
  type Actor,
  type Memory,
  type SqlDriver,
  type Stmt,
} from "../src/index.js";
import { MIGRATIONS, POSTGRES_MIGRATIONS } from "../src/storage/migrations.generated.js";
import { readConformance } from "./read.js";
import { associationConformance } from "./association.js";
import { continuityConformance } from "./continuity.js";
import { sharedMemoryConformance } from "./shared-memory.js";
import { proactivityConformance } from "./proactivity.js";
import { reviewConformance } from "./review.js";
import { suggestionsConformance } from "./suggestions.js";
import { signalsConformance } from "./signals.js";
import { gardenerConformance } from "./gardener.js";
import { dataConformance } from "./data.js";
import { embedConformance } from "./embed.js";

export interface Opened {
  db: SqlDriver;
  close(): void;
}

/** Opens a database at `file` (":memory:" or a path) through the adapter under test. */
export type Open = (file: string) => Opened;

const USER: Actor = { author: "user" };
const APP: Actor = { author: "app" };
const REVIEWER: Actor = { author: "reviewer", agentId: "reviewer-1" };
const LEAD: Actor = { author: "lead", agentId: "lead-1" };
const GARDENER: Actor = { author: "gardener" };

const T0 = new Date("2026-10-01T12:00:00.000Z");

export function conformance(name: string, open: Open): void {
  describe(`${name}: driver`, () => {
    let h: Opened;
    beforeEach(() => {
      h = open(":memory:");
    });
    afterEach(() => h.close());

    it("executes statements and returns rows and rowsAffected", async () => {
      await h.db.execute("CREATE TABLE t (name TEXT, flag INTEGER)");
      const ins = await h.db.execute("INSERT INTO t (name, flag) VALUES (?, ?), (?, ?)", ["a", true, "b", undefined]);
      expect(ins.rowsAffected).toBe(2);
      const { rows } = await h.db.execute("SELECT name, flag FROM t ORDER BY name");
      expect(rows).toEqual([
        { name: "a", flag: 1 },
        { name: "b", flag: null },
      ]);
      expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype);
      const upd = await h.db.execute("UPDATE t SET flag = 0");
      expect(upd.rowsAffected).toBe(2);
    });

    it("commits a batch atomically", async () => {
      await h.db.execute("CREATE TABLE t (v TEXT UNIQUE)");
      await h.db.batch([
        { sql: "INSERT INTO t (v) VALUES (?)", params: ["a"] },
        { sql: "INSERT INTO t (v) VALUES (?)", params: ["b"] },
      ]);
      expect((await h.db.execute("SELECT COUNT(*) AS n FROM t")).rows[0]!.n).toBe(2);
    });

    it("rolls back the whole batch when one statement fails", async () => {
      await h.db.execute("CREATE TABLE t (v TEXT UNIQUE)");
      await expect(
        h.db.batch([
          { sql: "INSERT INTO t (v) VALUES (?)", params: ["a"] },
          { sql: "INSERT INTO t (v) VALUES (?)", params: ["a"] },
        ]),
      ).rejects.toThrow();
      expect((await h.db.execute("SELECT COUNT(*) AS n FROM t")).rows[0]!.n).toBe(0);
      // The connection is usable afterwards (no transaction left open).
      await h.db.batch([{ sql: "INSERT INTO t (v) VALUES (?)", params: ["c"] }]);
      expect((await h.db.execute("SELECT COUNT(*) AS n FROM t")).rows[0]!.n).toBe(1);
    });
  });

  describe(`${name}: migrations`, () => {
    let h: Opened;
    beforeEach(() => {
      h = open(":memory:");
    });
    afterEach(() => h.close());

    it("applies the schema once and is idempotent", async () => {
      const postgres = h.db.dialect === "postgres";
      const migrations = postgres ? POSTGRES_MIGRATIONS : MIGRATIONS;
      const first = await migrate(h.db, () => T0);
      expect(first).toEqual({ from: 0, to: SCHEMA_VERSION, applied: migrations.map((m) => m.name) });
      const second = await migrate(h.db, () => T0);
      expect(second).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION, applied: [] });
      const { rows } = await h.db.execute(
        postgres
          ? "SELECT indexname FROM pg_indexes WHERE schemaname = 'xavier' AND indexname = 'entries_fts'"
          : "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'entries_fts'",
      );
      expect(rows).toHaveLength(1);
    });

    it("refuses to run before migrate() with autoMigrate: false, and against a newer schema", async () => {
      const memory = createMemory({ db: h.db, now: () => T0, autoMigrate: false });
      await expect(memory.recall("anything")).rejects.toBeInstanceOf(SchemaError);
      await memory.migrate();
      await expect(memory.recall("anything")).resolves.toEqual([]);

      await h.db.execute("UPDATE xavier_meta SET value = ? WHERE key = 'schema_version'", [String(SCHEMA_VERSION + 1)]);
      await expect(migrate(h.db)).rejects.toBeInstanceOf(SchemaError);
      const fresh = createMemory({ db: h.db });
      await expect(fresh.facts.get("e_x")).rejects.toThrow(/newer than this version/);
    });

    it("turns shadow notifications, and the items of a shadow digest, into suppressed ones", async () => {
      await migrate(h.db, () => T0);
      const at = T0.toISOString();
      const insert =
        "INSERT INTO notifications (id, ns, subject, kind, status, reason, message, digest_id, delivered_at, deliver_at, created_at) VALUES (?, 'default', 'ana', ?, ?, 'r', 'm', ?, ?, ?, ?)";
      await h.db.batch([
        { sql: insert, params: ["n_d", "digest", "shadow", null, at, at, at] },
        { sql: insert, params: ["n_i", "alert", "digested", "n_d", at, at, at] },
        { sql: insert, params: ["n_s", "alert", "shadow", null, at, at, at] },
        { sql: insert, params: ["n_ok", "alert", "delivered", null, at, at, at] },
        { sql: "DELETE FROM xavier_meta WHERE key = 'migration:0021_drop_shadow'" },
        { sql: "UPDATE xavier_meta SET value = '20' WHERE key = 'schema_version'" },
      ]);
      expect((await migrate(h.db, () => T0)).applied).toEqual(["0021_drop_shadow"]);
      const { rows } = await h.db.execute("SELECT id, status, delivered_at FROM notifications ORDER BY id");
      expect(rows.map((r) => [r.id, r.status, r.delivered_at])).toEqual([
        ["n_d", "suppressed", null],
        ["n_i", "suppressed", null],
        ["n_ok", "delivered", at],
        ["n_s", "suppressed", null],
      ]);
    });
  });

  describe(`${name}: no setup`, () => {
    it("creates the schema on first use, from a tool call as well as from memory", async () => {
      const viaTool = open(":memory:");
      const viaMemory = open(":memory:");
      const memory = createMemory({ db: viaTool.db, now: () => T0, timezone: "Europe/Lisbon" });
      const { tools } = memory.forAgent({ agentId: "lead", user: "ana" });
      expect(await tools.find((t) => t.name === "memory_search")?.execute({ query: "dog" })).toBeTypeOf("string");
      await memory.idle();
      expect((await memory.users.get("ana")).timezone).toBe("Europe/Lisbon");
      expect((await memory.users.set("ana", { timezone: "Asia/Tokyo" })).timezone).toBe("Asia/Tokyo");
      await expect(createMemory({ db: viaMemory.db }).recall("anything")).resolves.toEqual([]);
      expect(() => createMemory({ db: viaMemory.db, timezone: "Nowhere" })).toThrow(/unknown timezone/);
      viaTool.close();
      viaMemory.close();
    });
  });

  describe(`${name}: message keys`, () => {
    it("saves a keyed message once per session and keeps repeated words without a key", async () => {
      const h = open(":memory:");
      const memory = createMemory({ db: h.db, now: () => T0 });
      const log = (content: string, key?: string, session = "s1") =>
        memory.sessions.log(session, { role: "user", content, user: "ana", ...(key ? { key } : {}) });

      const first = await log("yes", "t1");
      const again = await log("yes", "t1");
      expect(again).toMatchObject({ messageId: first.messageId, duplicate: true });
      expect((await log("yes", "t2")).duplicate).toBe(false);
      expect((await log("yes")).duplicate).toBe(false);
      expect((await log("yes")).duplicate).toBe(false);
      expect((await log("yes", "t1", "s2")).duplicate).toBe(false);
      expect((await memory.sessions.messages("s1")).length).toBe(4);
      await expect(log("yes", " ")).rejects.toThrow(/key must be/);
      h.close();
    });
  });

  describe(`${name}: cues`, () => {
    it("keeps a fact that came with too many cues, trimming the longest lists", async () => {
      const opened = open(":memory:");
      const memory = createMemory({ db: opened.db, now: () => T0 });
      const activities = Array.from({ length: 14 }, (_, i) => `activity ${i}`);
      const entry = await memory.facts.add(
        {
          path: "peers/ana.md",
          user: "ana",
          content: "Is vegetarian",
          kind: "preference",
          cues: { activities, places: ["restaurant"] },
        },
        { author: "user" },
      );
      expect(entry.cues).toEqual({ activities: activities.slice(0, 11), places: ["restaurant"] });
      opened.close();
    });
  });

  describe(`${name}: CAS guard`, () => {
    let h: Opened;
    beforeEach(async () => {
      h = open(":memory:");
      await migrate(h.db);
      await h.db.execute(
        "INSERT INTO entries (id, ns, path, content, version, author, kind, content_hash, created_at, updated_at) VALUES ('e1', 'default', 'MEMORY.md', 'x', 2, 'user', 'preference', 'h', 't', 't')",
      );
    });
    afterEach(() => h.close());

    const bump = (to: string): Stmt => ({
      sql: "UPDATE entries SET content = ?, version = version + 1 WHERE id = 'e1'",
      params: [to],
    });

    it("commits a guarded batch when the version matches, leaving no guard rows", async () => {
      await h.db.batch([guard("entries", "default", "e1", 2), bump("y"), CLEAR_GUARDS]);
      const { rows } = await h.db.execute("SELECT content, version FROM entries WHERE id = 'e1'");
      expect(rows[0]).toEqual({ content: "y", version: 3 });
      expect((await h.db.execute("SELECT COUNT(*) AS n FROM cas_guard")).rows[0]!.n).toBe(0);
    });

    it("fails a guarded batch on a stale version and rolls all of it back", async () => {
      await expect(h.db.batch([guard("entries", "default", "e1", 1), bump("y"), CLEAR_GUARDS])).rejects.toThrow(
        /xavier_cas_conflict|constraint/i,
      );
      // Statements before the guard roll back too.
      await expect(
        h.db.batch([
          {
            sql: "INSERT INTO journal (id, ns, type, content, author, created_at) VALUES ('j1', 'default', 'note', 'n', 'app', 't')",
          },
          guard("entries", "default", "e1", 1),
          bump("y"),
          CLEAR_GUARDS,
        ]),
      ).rejects.toThrow();
      const { rows } = await h.db.execute("SELECT content, version FROM entries WHERE id = 'e1'");
      expect(rows[0]).toEqual({ content: "x", version: 2 });
      expect((await h.db.execute("SELECT COUNT(*) AS n FROM journal")).rows[0]!.n).toBe(0);
      expect((await h.db.execute("SELECT COUNT(*) AS n FROM cas_guard")).rows[0]!.n).toBe(0);
    });

    it("fails when the row does not exist", async () => {
      await expect(h.db.batch([guard("entries", "default", "nope", 1), CLEAR_GUARDS])).rejects.toThrow();
    });
  });

  describe(`${name}: entries`, () => {
    let h: Opened;
    let memory: Memory;
    let clock: Date;
    beforeEach(async () => {
      h = open(":memory:");
      clock = T0;
      memory = createMemory({ db: h.db, now: () => clock });
      await memory.migrate();
    });
    afterEach(() => h.close());

    it("adds an entry with defaults, author and a first history version", async () => {
      const e = await memory.facts.add(
        { path: "MEMORY.md", content: "  Prefers tea over coffee ", kind: "preference" },
        REVIEWER,
      );
      expect(e).toMatchObject({
        content: "Prefers tea over coffee",
        version: 1,
        status: "active",
        author: "reviewer",
        agentId: "reviewer-1",
        basis: "explicit",
        observedAt: T0.toISOString(),
      });
      expect(await memory.facts.get(e.id)).toEqual(e);
      const hist = await memory.history(e.id);
      expect(hist.versions.map((v) => [v.version, v.author, v.agentId])).toEqual([[1, "reviewer", "reviewer-1"]]);
      const goal = await memory.facts.add(
        { path: "people/ana.md", user: "ana", content: "Run a marathon", kind: "goal" },
        USER,
      );
      expect(goal.loopState).toBe("open");
    });

    it("validates everything before writing and reports every problem", async () => {
      const err = await memory.facts
        .add({ path: "notes/x.md", content: "y".repeat(201), kind: "nonsense" as never, basis: "inferred" }, APP)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).issues.length).toBeGreaterThanOrEqual(4);
      await expect(memory.facts.add({ path: "MEMORY.md", content: "Busy", kind: "state" }, APP)).rejects.toThrow(
        /expires_at/,
      );
      await expect(
        memory.facts.add({ path: "peers/bo.md", user: "ana", content: "x", kind: "attribute" }, APP),
      ).rejects.toThrow(ValidationError);
      await expect(memory.facts.add({ path: "people/ana.md", content: "x", kind: "attribute" }, APP)).rejects.toThrow(
        ValidationError,
      );
      await expect(
        memory.facts.add(
          { path: "MEMORY.md", content: "Guess", kind: "insight", basis: "inferred", premiseIds: ["e_missing"] },
          APP,
        ),
      ).rejects.toThrow(/premises/);
      expect((await h.db.execute("SELECT COUNT(*) AS n FROM entries")).rows[0]!.n).toBe(0);
      expect((await h.db.execute("SELECT COUNT(*) AS n FROM history")).rows[0]!.n).toBe(0);
    });

    it("rejects an exact duplicate per subject, after normalization", async () => {
      const a = await memory.facts.add({ path: "MEMORY.md", content: "Lives in Lisbon.", kind: "attribute" }, APP);
      const err = await memory.facts
        .add({ path: "MEMORY.md", content: "lives  in LISBON", kind: "attribute" }, USER)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DuplicateError);
      expect((err as DuplicateError).existingId).toBe(a.id);
      // Another subject may hold the same text.
      await memory.facts.add(
        { path: "people/ana.md", user: "ana", content: "Lives in Lisbon", kind: "attribute" },
        APP,
      );
    });

    it("edits in place with the next version and keeps the old text in history", async () => {
      const e = await memory.facts.add(
        { path: "MEMORY.md", content: "Has a dog named Rex", kind: "attribute" },
        REVIEWER,
      );
      clock = new Date(T0.getTime() + 1000);
      const edited = await memory.facts.edit(e.id, { content: "Has a dog named Rocks" }, USER);
      expect(edited).toMatchObject({ id: e.id, version: 2, author: "user", content: "Has a dog named Rocks" });
      const hist = await memory.history(e.id);
      expect(hist.versions.map((v) => v.entry.content)).toEqual(["Has a dog named Rex", "Has a dog named Rocks"]);
      expect(hist.chain.map((c) => c.id)).toEqual([e.id]);
    });

    it("reports a conflict for a stale expectedVersion and writes nothing", async () => {
      const e = await memory.facts.add({ path: "MEMORY.md", content: "Speaks Portuguese", kind: "attribute" }, APP);
      await memory.facts.edit(e.id, { content: "Speaks Portuguese and English" }, APP, { expectedVersion: 1 });
      await expect(
        memory.facts.edit(e.id, { content: "Speaks only English" }, APP, { expectedVersion: 1 }),
      ).rejects.toBeInstanceOf(ConflictError);
      expect((await memory.facts.get(e.id))!.content).toBe("Speaks Portuguese and English");
    });

    it("retries after a concurrent write lands between read and batch (I6)", async () => {
      const raced = racingDriver(h.db);
      const m = createMemory({ db: raced.db, now: () => clock });
      const e = await m.facts.add({ path: "MEMORY.md", content: "Works at Acme", kind: "attribute" }, APP);
      raced.beforeNextGuardedBatch(() =>
        h.db.execute("UPDATE entries SET version = version + 1, salience = 0.5 WHERE id = ?", [e.id]),
      );
      const edited = await m.facts.edit(e.id, { content: "Works at Initech" }, APP);
      expect(edited.version).toBe(3);
      expect(edited.salience).toBe(0.5); // the retry re-read the concurrent change
      expect(raced.guardedBatches).toBe(2);

      // With an expected version the race surfaces as a ConflictError instead.
      raced.beforeNextGuardedBatch(() => h.db.execute("UPDATE entries SET version = version + 1 WHERE id = ?", [e.id]));
      await expect(
        m.facts.edit(e.id, { content: "Works at Hooli" }, APP, { expectedVersion: 3 }),
      ).rejects.toBeInstanceOf(ConflictError);
      expect((await m.facts.get(e.id))!.content).toBe("Works at Initech");
    });

    it("gives up after three retries", async () => {
      const raced = racingDriver(h.db);
      const m = createMemory({ db: raced.db, now: () => clock });
      const e = await m.facts.add({ path: "MEMORY.md", content: "Owns a bike", kind: "attribute" }, APP);
      raced.alwaysRace((id) => h.db.execute("UPDATE entries SET version = version + 1 WHERE id = ?", [id]), e.id);
      await expect(m.facts.edit(e.id, { content: "Owns two bikes" }, APP)).rejects.toBeInstanceOf(ConflictError);
      expect(raced.guardedBatches).toBe(4);
    });

    it("enforces authority: user > app > reviewer > lead, and the gardener never touches user rows (I5)", async () => {
      const mine = await memory.facts.add(
        { path: "MEMORY.md", content: "Allergic to peanuts", kind: "attribute" },
        USER,
      );
      await expect(memory.facts.edit(mine.id, { content: "Not allergic" }, APP)).rejects.toBeInstanceOf(AuthorityError);
      await expect(memory.facts.archive(mine.id, "stale", GARDENER)).rejects.toBeInstanceOf(AuthorityError);
      await expect(memory.facts.replace(mine.id, { content: "Allergic to nuts" }, GARDENER)).rejects.toBeInstanceOf(
        AuthorityError,
      );

      const byReviewer = await memory.facts.add(
        { path: "MEMORY.md", content: "Likes jazz", kind: "preference" },
        REVIEWER,
      );
      await expect(memory.facts.edit(byReviewer.id, { content: "Likes free jazz" }, LEAD)).rejects.toBeInstanceOf(
        AuthorityError,
      );
      const edited = await memory.facts.edit(byReviewer.id, { content: "Likes free jazz" }, APP);
      expect(edited.author).toBe("app");
      await expect(memory.facts.edit(byReviewer.id, { content: "Likes bebop" }, REVIEWER)).rejects.toBeInstanceOf(
        AuthorityError,
      );
    });

    it("supersedes one way and links the chain (I12)", async () => {
      const old = await memory.facts.add(
        { path: "people/ana.md", user: "ana", content: "Lives in Porto", kind: "attribute" },
        APP,
      );
      clock = new Date(T0.getTime() + 60_000);
      const { old: retired, entry } = await memory.facts.replace(old.id, { content: "Lives in Lisbon" }, REVIEWER);
      expect(retired).toMatchObject({ status: "superseded", supersededBy: entry.id, version: 2 });
      expect(entry).toMatchObject({
        path: "people/ana.md",
        user: "ana",
        kind: "attribute",
        status: "active",
        author: "reviewer",
      });

      await expect(memory.facts.replace(old.id, { content: "Lives in Faro" }, APP)).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(memory.facts.edit(old.id, { content: "Lives in Faro" }, USER)).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(memory.facts.replace(entry.id, { content: "Lives in Lisbon." }, APP)).rejects.toThrow(/same fact/);
      await expect(
        memory.facts.replace(entry.id, { content: "Lives in Faro", user: "bo" }, APP),
      ).rejects.toBeInstanceOf(ValidationError);

      const hist = await memory.history(entry.id);
      expect(hist.chain.map((c) => c.content)).toEqual(["Lives in Porto", "Lives in Lisbon"]);
      expect((await memory.history(old.id)).versions.map((v) => v.entry.status)).toEqual(["active", "superseded"]);
    });

    it("archives with a reason, as a tombstone with history kept (I3)", async () => {
      const e = await memory.facts.add(
        { path: "topics/cooking.md", content: "Bakes sourdough", kind: "routine" },
        REVIEWER,
      );
      await expect(memory.facts.archive(e.id, " ", APP)).rejects.toBeInstanceOf(ValidationError);
      const archived = await memory.facts.archive(e.id, "user stopped baking", APP);
      expect(archived).toMatchObject({
        status: "archived",
        archivedBy: "app",
        archivedReason: "user stopped baking",
        version: 2,
      });
      await expect(memory.facts.archive(e.id, "again", APP)).rejects.toBeInstanceOf(ValidationError);
      expect(await memory.facts.get(e.id)).not.toBeNull();
      expect((await memory.history(e.id)).versions).toHaveLength(2);
      // An archived fact's text can be added again.
      await memory.facts.add({ path: "topics/cooking.md", content: "Bakes sourdough", kind: "routine" }, REVIEWER);
    });

    it("throws NotFoundError for unknown ids", async () => {
      await expect(memory.facts.edit("e_nope", { content: "x" }, USER)).rejects.toBeInstanceOf(NotFoundError);
      await expect(memory.history("e_nope")).rejects.toBeInstanceOf(NotFoundError);
      await expect(memory.forget("e_nope")).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe(`${name}: recall`, () => {
    let h: Opened;
    let memory: Memory;
    let clock: Date;
    beforeEach(async () => {
      h = open(":memory:");
      clock = T0;
      memory = createMemory({ db: h.db, now: () => clock });
      await memory.migrate();
    });
    afterEach(() => h.close());

    it("finds active facts by words, stems and accents, never superseded, archived or expired ones", async () => {
      const coffee = await memory.facts.add(
        { path: "MEMORY.md", content: "Drinks black coffee every morning", kind: "routine" },
        APP,
      );
      await memory.facts.add({ path: "MEMORY.md", content: "Lives in São Paulo", kind: "attribute" }, APP);
      const old = await memory.facts.add(
        { path: "MEMORY.md", content: "Plays tennis on weekends", kind: "routine" },
        APP,
      );
      await memory.facts.replace(old.id, { content: "Plays padel on weekends" }, APP);
      const gone = await memory.facts.add(
        { path: "MEMORY.md", content: "Collects tennis rackets", kind: "attribute" },
        APP,
      );
      await memory.facts.archive(gone.id, "wrong", APP);
      await memory.facts.add(
        {
          path: "MEMORY.md",
          content: "Recovering from a tennis elbow",
          kind: "state",
          expiresAt: "2026-10-05T00:00:00Z",
        },
        APP,
      );

      expect((await memory.recall("what coffee does she drink?")).map((r) => r.id)).toEqual([coffee.id]);
      expect((await memory.recall("sao paulo")).map((r) => r.content)).toEqual(["Lives in São Paulo"]);
      expect((await memory.recall("playing")).map((r) => r.content)).toEqual(["Plays padel on weekends"]);
      expect((await memory.recall("tennis")).map((r) => r.content)).toEqual(["Recovering from a tennis elbow"]);
      clock = new Date("2026-10-06T00:00:00Z");
      expect(await memory.recall("tennis")).toEqual([]);
      expect(await memory.recall("?? -- * NEAR(")).toEqual([]);
    });

    it("scopes to the subject plus shared rows", async () => {
      await memory.facts.add(
        { path: "people/ana.md", user: "ana", content: "Ana likes hiking", kind: "preference" },
        APP,
      );
      await memory.facts.add({ path: "people/bo.md", user: "bo", content: "Bo likes hiking", kind: "preference" }, APP);
      await memory.facts.add(
        { path: "procedures/trips.md", content: "Suggest hiking trails near the user", kind: "instruction" },
        APP,
      );

      const forAna = await memory.recall("hiking", { user: "ana" });
      expect(forAna.map((r) => r.content).sort()).toEqual(["Ana likes hiking", "Suggest hiking trails near the user"]);
      expect((await memory.recall("hiking")).map((r) => r.content)).toEqual(["Suggest hiking trails near the user"]);
      const other = createMemory({ db: h.db, ns: "other", now: () => clock });
      expect(await other.recall("hiking", { user: "ana" })).toEqual([]);
    });

    it("finds a page's facts by any word of its name (§4.2)", async () => {
      const job = await memory.facts.add(
        { path: "people/partner-maria.md", user: "ana", content: "Works as a nurse", kind: "attribute" },
        APP,
      );
      await memory.facts.add(
        { path: "people/the-baker.md", user: "ana", content: "Sells rye bread", kind: "attribute" },
        APP,
      );
      const found = await memory.recall("what does my partner do?", { user: "ana" });
      expect(found.map((r) => r.id)).toEqual([job.id]);
      expect(found[0]!.context).toBe("re: partner-maria");
      expect((await memory.recall("how is maria", { user: "ana" })).map((r) => r.id)).toEqual([job.id]);
      expect(await memory.recall("the weather", { user: "ana" })).toEqual([]);
      expect(await memory.recall("partner", { user: "bo" })).toEqual([]);
    });

    it("ranks by authority, basis, path and recency on top of BM25", async () => {
      const lead = await memory.facts.add(
        { path: "topics/food.md", content: "Enjoys spicy ramen", kind: "preference" },
        LEAD,
      );
      const user = await memory.facts.add(
        { path: "topics/drinks.md", content: "Enjoys spicy margaritas", kind: "preference" },
        USER,
      );
      let ranked = await memory.recall("enjoys spicy");
      expect(ranked.map((r) => r.id)).toEqual([user.id, lead.id]);

      const inferred = await memory.facts.add(
        {
          path: "topics/food.md",
          content: "Enjoys spicy food generally",
          kind: "preference",
          basis: "inferred",
          premiseIds: [lead.id],
        },
        LEAD,
      );
      ranked = await memory.recall("enjoys spicy");
      expect(ranked.at(-1)!.id).toBe(inferred.id);

      clock = new Date(T0.getTime() + 2 * 365 * 86_400_000);
      const fresh = await memory.facts.add(
        { path: "topics/food.md", content: "Enjoys spicy tacos", kind: "preference" },
        LEAD,
      );
      ranked = await memory.recall("enjoys spicy");
      expect(ranked[0]!.id).toBe(fresh.id);
      // Identity and instructions don't decay.
      const rule = await memory.facts.add(
        {
          path: "MEMORY.md",
          content: "Enjoys spicy: always warn about heat",
          kind: "instruction",
          observedAt: T0.toISOString(),
        },
        APP,
      );
      ranked = await memory.recall("enjoys spicy");
      expect(ranked[0]!.id).toBe(rule.id);
    });

    it("filters by a time asked for, and only ranks by it when nothing was said then", async () => {
      await memory.facts.add(
        { path: "MEMORY.md", content: "Went camping at the lake", kind: "episode", observedAt: "2025-07-01T10:00:00Z" },
        APP,
      );
      const told = await memory.facts.add(
        { path: "MEMORY.md", content: "Saw the Perseids on a camping trip in 2025", kind: "episode" },
        APP,
      );
      expect((await memory.recall("what did we do camping last year?")).map((r) => r.content)).toEqual([
        "Went camping at the lake",
      ]);
      await memory.facts.add({ path: "MEMORY.md", content: "Hiked a volcano", kind: "episode" }, APP);
      // Nothing about meteors was said in 2025; the trip was told this year.
      expect((await memory.recall("what did we see on the meteor trip last year?"))[0]!.id).toBe(told.id);
    });

    it("limits to k, spreads near-duplicates with MMR and packs within the token budget", async () => {
      for (let i = 0; i < 12; i++) {
        await memory.facts.add(
          { path: "MEMORY.md", content: `Garden fact number ${i} about tomatoes`, kind: "attribute" },
          APP,
        );
      }
      await memory.facts.add(
        { path: "MEMORY.md", content: "Grows basil next to the tomatoes", kind: "attribute" },
        APP,
      );
      const results = await memory.recall("tomatoes garden basil");
      expect(results.length).toBeLessThanOrEqual(8);
      expect(results.slice(0, 2).map((r) => r.content)).toContain("Grows basil next to the tomatoes");
      const tight = await memory.recall("tomatoes", { budget: 30 });
      expect(tight.length).toBeGreaterThan(0);
      expect(tight.length).toBeLessThan(3);
      expect((await memory.recall("tomatoes", { k: 2 })).length).toBe(2);
    });
  });

  describe(`${name}: forget`, () => {
    let h: Opened;
    let memory: Memory;
    let dir: string;
    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "xavier-"));
      h = open(join(dir, "memory.db"));
      memory = createMemory({ db: h.db, now: () => T0, secret: "test-secret" });
      await memory.migrate();
    });
    afterEach(() => {
      h.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const fileBytes = () => (h.db.dialect === "postgres" ? Buffer.alloc(0) : readFileSync(join(dir, "memory.db")));
    const count = async (sql: string, params: unknown[] = []) => Number((await h.db.execute(sql, params)).rows[0]!.n);

    it("forgets one fact, its older versions and what was inferred from it, and redacts its messages", async () => {
      await h.db.batch([
        { sql: "INSERT INTO sessions (ns, session_id, subject) VALUES ('default', 's1', 'ana')" },
        {
          sql: "INSERT INTO messages (id, ns, session_id, role, content, created_at) VALUES ('m1', 'default', 's1', 'user', 'I moved to Quixadazinho last week', 't')",
        },
        {
          sql: "INSERT INTO messages (id, ns, session_id, role, content, created_at) VALUES ('m2', 'default', 's1', 'user', 'unrelated chatter', 't')",
        },
      ]);
      const v1 = await memory.facts.add(
        {
          path: "people/ana.md",
          user: "ana",
          content: "Lives in Quixadazinho",
          kind: "attribute",
          originMsgIds: ["m1"],
        },
        REVIEWER,
      );
      const { entry: v2 } = await memory.facts.replace(v1.id, { content: "Lives in Quixadazinho downtown" }, REVIEWER);
      const inferred = await memory.facts.add(
        {
          path: "people/ana.md",
          user: "ana",
          content: "Probably commutes from Quixadazinho",
          kind: "attribute",
          basis: "inferred",
          premiseIds: [v2.id],
        },
        REVIEWER,
      );
      const deeper = await memory.facts.add(
        {
          path: "MEMORY.md",
          content: "Morning meetings are hard for the user",
          kind: "preference",
          basis: "inferred",
          premiseIds: [inferred.id],
        },
        REVIEWER,
      );
      const unrelated = await memory.facts.add(
        { path: "people/ana.md", user: "ana", content: "Has a cat", kind: "attribute" },
        REVIEWER,
      );
      await h.db.batch([
        {
          sql: "INSERT INTO signals (id, ns, subject, key, value_json, source_entry_id, author, valid_from) VALUES ('sg1', 'default', 'ana', 'city', '\"Quixadazinho\"', ?, 'reviewer', 't')",
          params: [v2.id],
        },
        {
          sql: "INSERT INTO history (ns, table_name, row_id, version, content_json, author, created_at) VALUES ('default', 'signals', 'sg1', 1, '{\"value\":\"Quixadazinho\"}', 'reviewer', 't')",
        },
        {
          sql: "INSERT INTO vectors (ns, entry_id, model, dims) VALUES ('default', ?, 'm', 2)",
          params: [v2.id],
        },
        {
          sql: "INSERT INTO watch_state (ns, entry_id, body) VALUES ('default', ?, 'check Quixadazinho weather')",
          params: [inferred.id],
        },
      ]);

      const heard: string[][] = [];
      memory.onForget((_r, ids) => {
        heard.push(ids);
      });
      const { receipt, entryIds } = await memory.forget(v2.id, { requestedVia: "user_tool" });

      expect(new Set(entryIds)).toEqual(new Set([v1.id, v2.id, inferred.id, deeper.id]));
      expect(heard).toEqual([entryIds]);
      expect(receipt).toMatchObject({ scope: "entry", targetId: v2.id, subjectHash: null, requestedVia: "user_tool" });
      expect(receipt.rowCounts).toEqual({
        history: 6,
        signals: 1,
        vectors: 1,
        watch_state: 1,
        asides: 0,
        events: 0,
        journal_digests: 0,
        journal: 0,
        digests: 0,
        notifications: 0,
        messages_redacted: 1,
        entries: 4,
      });
      expect(await memory.erasures()).toEqual([receipt]);

      expect(await count("SELECT COUNT(*) AS n FROM entries")).toBe(1);
      expect((await memory.facts.get(unrelated.id))!.content).toBe("Has a cat");
      expect(await count("SELECT COUNT(*) AS n FROM history WHERE row_id <> ?", [unrelated.id])).toBe(0);
      expect(await count("SELECT COUNT(*) AS n FROM signals")).toBe(0);
      expect(await count("SELECT COUNT(*) AS n FROM vectors")).toBe(0);
      expect(await count("SELECT COUNT(*) AS n FROM watch_state")).toBe(0);
      const msgs = (await h.db.execute("SELECT id, content FROM messages ORDER BY id")).rows;
      expect(msgs).toEqual([
        { id: "m1", content: FORGOTTEN },
        { id: "m2", content: "unrelated chatter" },
      ]);
      await expectNoTrace(h.db, "quixadazinho");
      expect(fileBytes().includes("Quixadazinho")).toBe(false);
      expect(JSON.stringify(receipt)).not.toMatch(/quixadazinho/i);
    });

    it("keeps a newer version when an older one is forgotten", async () => {
      const v1 = await memory.facts.add({ path: "MEMORY.md", content: "Works at Zorblax", kind: "attribute" }, APP);
      const { entry: v2 } = await memory.facts.replace(v1.id, { content: "Works at Initech" }, APP);
      const { entryIds } = await memory.forget(v1.id);
      expect(entryIds).toEqual([v1.id]);
      expect((await memory.facts.get(v2.id))!.status).toBe("active");
      expect((await memory.history(v2.id)).chain.map((e) => e.id)).toEqual([v2.id]);
      await expectNoTrace(h.db, "zorblax");
    });

    it("forgets everything about a subject in every table, and the receipt names only an HMAC", async () => {
      await h.db.batch([
        {
          sql: "INSERT INTO sessions (ns, session_id, subject) VALUES ('default', 's1', 'ana'), ('default', 's2', 'bo')",
        },
        {
          sql: "INSERT INTO messages (id, ns, session_id, role, content, created_at) VALUES ('m1', 'default', 's1', 'user', 'my nickname is Flumpelstein', 't'), ('m2', 'default', 's2', 'user', 'hello from bo', 't')",
        },
        {
          sql: "INSERT INTO journal (id, ns, subject, type, content, author, created_at) VALUES ('j1', 'default', 'ana', 'episode', 'Talked about Flumpelstein', 'reviewer', 't')",
        },
        {
          sql: "INSERT INTO history (ns, table_name, row_id, version, content_json, author, created_at) VALUES ('default', 'journal', 'j1', 1, '\"Flumpelstein\"', 'reviewer', 't')",
        },
        {
          sql: "INSERT INTO events (id, ns, subject, type, at) VALUES ('ev1', 'default', 'ana', 'opened', '2026-10-01T12:00:00.000Z'), ('ev2', 'default', 'bo', 'opened', '2026-10-01T12:00:00.000Z')",
        },
        { sql: "INSERT INTO entities (ns, subject, id, name) VALUES ('default', 'ana', 'en1', 'Flumpelstein')" },
        {
          sql: "INSERT INTO subjects (ns, subject, timezone) VALUES ('default', 'ana', 'Europe/Lisbon'), ('default', 'bo', 'UTC')",
        },
      ]);
      const nick = await memory.facts.add(
        { path: "people/ana.md", user: "ana", content: "Nickname is Flumpelstein", kind: "identity" },
        USER,
      );
      await memory.facts.add(
        { path: "peers/ana.md", user: "ana", content: "Prefers short answers", kind: "preference" },
        REVIEWER,
      );
      const shared = await memory.facts.add(
        {
          path: "MEMORY.md",
          content: "Some users go by Flumpelstein-style nicknames",
          kind: "attribute",
          basis: "inferred",
          premiseIds: [nick.id],
        },
        REVIEWER,
      );
      const bo = await memory.facts.add(
        { path: "people/bo.md", user: "bo", content: "Bo plays chess", kind: "attribute" },
        USER,
      );
      await h.db.execute(
        "INSERT INTO signals (id, ns, subject, key, value_json, source_entry_id, author, valid_from) VALUES ('sg1', 'default', 'ana', 'tone', '\"brief\"', ?, 'reviewer', 't')",
        [nick.id],
      );
      const other = createMemory({ db: h.db, ns: "other", now: () => T0, secret: "test-secret" });
      await other.facts.add(
        { path: "people/ana.md", user: "ana", content: "Ana in another namespace", kind: "attribute" },
        APP,
      );

      const { receipt, entryIds } = await memory.forget({ user: "ana" }, { requestedVia: "admin" });

      expect(entryIds).toContain(shared.id);
      expect(receipt).toMatchObject({ scope: "subject", targetId: null, requestedVia: "admin" });
      expect(receipt.subjectHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(receipt)).not.toContain("ana");
      expect(receipt.rowCounts).toMatchObject({
        entries: 3,
        signals: 1,
        messages: 1,
        journal: 1,
        sessions: 1,
        events: 1,
        entities: 1,
        subjects: 1,
      });
      expect(receipt.rowCounts.history).toBe(4); // three entries, one journal row

      // Same subject and secret → same hash, so an auditor can match a request to its receipt.
      const again = await memory.forget({ user: "ana" });
      expect(again.receipt.subjectHash).toBe(receipt.subjectHash);
      expect(Object.values(again.receipt.rowCounts).every((n) => n === 0)).toBe(true);

      for (const table of ["entries", "signals", "journal", "sessions", "events", "entities", "subjects"]) {
        expect(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE ns = 'default' AND subject = 'ana'`)).toBe(0);
      }
      expect(await count("SELECT COUNT(*) AS n FROM messages WHERE session_id = 's1'")).toBe(0);
      expect(await count("SELECT COUNT(*) AS n FROM messages WHERE session_id = 's2'")).toBe(1);
      expect((await memory.facts.get(bo.id))!.content).toBe("Bo plays chess");
      expect(await count("SELECT COUNT(*) AS n FROM events")).toBe(1);
      expect(await count("SELECT COUNT(*) AS n FROM entries WHERE ns = 'other'")).toBe(1);
      await expectNoTrace(h.db, "flumpelstein");
      expect(fileBytes().includes("Flumpelstein")).toBe(false);
      expect(fileBytes().includes("Prefers short answers")).toBe(false);
    });

    it("uses a generated per-namespace secret when none is given", async () => {
      const m = createMemory({ db: h.db, ns: "n2", now: () => T0 });
      const a = await m.forget({ user: "zed" });
      const b = await m.forget({ user: "zed" });
      expect(a.receipt.subjectHash).toBe(b.receipt.subjectHash);
      const withSecret = await memory.forget({ user: "zed" });
      expect(withSecret.receipt.subjectHash).not.toBe(a.receipt.subjectHash);
    });
  });

  describe(`${name}: mockModel`, () => {
    it("replays scripted outputs, errors and functions, and records calls", async () => {
      const model = mockModel([{ ok: 1 }, new Error("boom"), (req: { system: string }) => req.system.toUpperCase()]);
      const req = { system: "sys", messages: [{ role: "user" as const, content: "hi" }] };
      await expect(model.generate(req)).resolves.toEqual({ ok: 1 });
      await expect(model.generate(req)).rejects.toThrow("boom");
      await expect(model.generate(req)).resolves.toBe("SYS");
      await expect(model.generate(req)).rejects.toThrow(/no scripted response/);
      expect(model.calls).toHaveLength(4);
      expect(model.remaining()).toBe(0);
    });
  });

  readConformance(name, open);
  reviewConformance(name, open);
  suggestionsConformance(name, open);
  continuityConformance(name, open);
  associationConformance(name, open);
  sharedMemoryConformance(name, open);
  proactivityConformance(name, open);
  signalsConformance(name, open);
  gardenerConformance(name, open);
  dataConformance(name, open);
  embedConformance(name, open);
}

/** Nothing about the forgotten text is left in rows, history or the full-text index (I13). */
async function expectNoTrace(db: SqlDriver, word: string): Promise<void> {
  const like = `%${word}%`;
  for (const [table, col] of [
    ["entries", "content"],
    ["history", "content_json"],
    ["messages", "content"],
    ["journal", "content"],
    ["watch_state", "body"],
    ["signals", "value_json"],
    ["entities", "name"],
  ] as const) {
    const { rows } = await db.execute(`SELECT COUNT(*) AS n FROM ${table} WHERE lower(${col}) LIKE ?`, [like]);
    expect(rows[0]!.n, `${table}.${col}`).toBe(0);
  }
  if (db.dialect === "postgres") {
    for (const table of ["entries", "journal"]) {
      const { rows } = await db.execute(
        `SELECT COUNT(*) AS n FROM ${table} WHERE fts @@ websearch_to_tsquery('xavier.words', ?)`,
        [word],
      );
      expect(rows[0]?.n, `${table}.fts`).toBe(0);
    }
    return;
  }
  const { rows: hits } = await db.execute("SELECT rowid FROM entries_fts WHERE entries_fts MATCH ?", [`"${word}"`]);
  expect(hits).toEqual([]);
  const { rows: vocab } = await db.execute(
    "SELECT COUNT(*) AS n FROM entries_fts_data WHERE instr(block, CAST(? AS BLOB)) > 0",
    [word],
  );
  expect(vocab[0]!.n, "entries_fts_data").toBe(0);
  await db.execute("INSERT INTO entries_fts (entries_fts) VALUES ('integrity-check')");
  const { rows: grams } = await db.execute("SELECT COUNT(*) AS n FROM entries_trigram WHERE entries_trigram MATCH ?", [
    `"${word}"`,
  ]);
  expect(grams[0]!.n, "entries_trigram").toBe(0);
  const { rows: gramData } = await db.execute(
    "SELECT COUNT(*) AS n FROM entries_trigram_data WHERE instr(block, CAST(? AS BLOB)) > 0",
    [word.slice(0, 3)],
  );
  expect(gramData[0]!.n, "entries_trigram_data").toBe(0);
  await db.execute("INSERT INTO entries_trigram (entries_trigram) VALUES ('integrity-check')");
}

/** Wraps a driver so a test can land a concurrent write just before a guarded batch runs. */
function racingDriver(inner: SqlDriver) {
  let once: (() => Promise<unknown>) | null = null;
  let always: (() => Promise<unknown>) | null = null;
  const state = {
    guardedBatches: 0,
    beforeNextGuardedBatch(fn: () => Promise<unknown>) {
      once = fn;
      state.guardedBatches = 0;
    },
    alwaysRace<T>(fn: (arg: T) => Promise<unknown>, arg: T) {
      always = () => fn(arg);
      state.guardedBatches = 0;
    },
    db: {
      execute: (sql: string, params?: unknown[]) => inner.execute(sql, params),
      async batch(stmts: Stmt[]) {
        if (stmts.some((s) => s.sql.includes("cas_guard (ok)"))) {
          state.guardedBatches++;
          const race = once ?? always;
          once = null;
          if (race) await race();
        }
        return inner.batch(stmts);
      },
    } satisfies SqlDriver,
  };
  return state;
}
