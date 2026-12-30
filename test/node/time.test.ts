import { describe, expect, it } from "vitest";
import { dueTime } from "../../src/proactive/jobs.js";
import { resolveDate } from "../../src/core/time.js";

describe("dates models write", () => {
  it("a bare date runs through the end of that day; a date and time is that time, in the subject's zone", () => {
    expect(resolveDate("2026-10-02", "Europe/Lisbon")).toBe("2026-10-02T23:00:00.000Z");
    expect(resolveDate("2026-10-02 17:00", "Europe/Lisbon")).toBe("2026-10-02T16:00:00.000Z");
    expect(resolveDate("2026-10-02T17:00", "UTC")).toBe("2026-10-02T17:00:00.000Z");
    expect(resolveDate("2026-10-02 25:00", "UTC")).toBeNull();
  });

  it("a promise due at a time wakes at that time; one due on a day wakes that morning", () => {
    expect(dueTime(resolveDate("2026-10-02 17:00", "UTC")!, "UTC")).toBe("2026-10-02T17:00:00.000Z");
    expect(dueTime(resolveDate("2026-10-02", "UTC")!, "UTC")).toBe("2026-10-02T09:00:00.000Z");
  });
});
