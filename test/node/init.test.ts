import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInit } from "../../src/cli/init.js";

const XAVIER = { command: "npx", args: ["-y", "xavier", "mcp"] };

describe("xavier init", () => {
  let dir: string;
  let config: string;
  const read = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "xavier-init-"));
    config = join(dir, "mcp.json");
    vi.stubEnv("HOME", dir);
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    vi.spyOn(console, "log").mockReturnValue();
    vi.spyOn(console, "error").mockReturnValue();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true });
  });

  it("merges into an existing config, keeping other servers, keys, mode and symlink", () => {
    const real = join(dir, "dotfiles.json");
    const before = { theme: "dark", mcpServers: { github: { command: "gh-mcp", env: { TOKEN: "t" } } } };
    writeFileSync(real, JSON.stringify(before), { mode: 0o640 });
    symlinkSync(real, config);
    expect(runInit({ config })).toBe(0);
    expect(read(real)).toEqual({ ...before, mcpServers: { ...before.mcpServers, xavier: XAVIER } });
    expect(lstatSync(config).isSymbolicLink()).toBe(true);
    expect(statSync(real).mode & 0o777).toBe(0o640);
    expect(readdirSync(dir).sort()).toEqual(["dotfiles.json", "mcp.json"]);
  });

  it("creates a missing file, and leaves a xavier server that is already there alone", () => {
    const nested = join(dir, "new", "mcp.json");
    expect(runInit({ config: nested })).toBe(0);
    expect(read(nested)).toEqual({ mcpServers: { xavier: XAVIER } });
    const custom = JSON.stringify({ mcpServers: { xavier: { command: "bunx", env: { XAVIER_DB: "/x.db" } } } });
    writeFileSync(config, custom);
    expect(runInit({ config })).toBe(0);
    expect(readFileSync(config, "utf8")).toBe(custom);
  });

  it("writes nothing with --dry-run", () => {
    const nested = join(dir, "new", "mcp.json");
    expect(runInit({ config: nested, "dry-run": true })).toBe(0);
    expect(existsSync(join(dir, "new"))).toBe(false);
  });

  it.each(["{ // comment\n}", "[]", '{"mcpServers": []}'])("refuses %j and leaves it unchanged", (text) => {
    writeFileSync(config, text);
    expect(runInit({ config })).toBe(1);
    expect(readFileSync(config, "utf8")).toBe(text);
  });

  it("configures the clients it finds, or the one named", () => {
    expect(runInit({})).toBe(1);
    expect(runInit({ client: "vim" })).toBe(1);
    const project = join(dir, ".mcp.json");
    writeFileSync(project, "{}");
    expect(runInit({})).toBe(0);
    expect(read(project)).toEqual({ mcpServers: { xavier: XAVIER } });
    writeFileSync(join(dir, ".claude.json"), '{"numStartups": 3}');
    mkdirSync(join(dir, ".cursor"));
    expect(runInit({ client: "all" })).toBe(0);
    expect(read(join(dir, ".claude.json"))).toEqual({ numStartups: 3, mcpServers: { xavier: XAVIER } });
    expect(read(join(dir, ".cursor", "mcp.json"))).toEqual({ mcpServers: { xavier: XAVIER } });
    const support = process.platform === "darwin" ? join("Library", "Application Support") : ".config";
    const desktop = join(dir, support, "Claude", "claude_desktop_config.json");
    expect(existsSync(desktop)).toBe(false);
    expect(runInit({ client: "claude-desktop" })).toBe(0);
    expect(read(desktop)).toEqual({ mcpServers: { xavier: XAVIER } });
  });
});
