import { XavierError } from "../core/errors.js";
import type { Memory } from "../core/memory.js";
import { isJournalPath, relationshipAgent } from "../recall/render.js";
import type { Actor } from "../core/types.js";

/** The tool to list in `tools` on a Messages API request (it needs its beta header). */
export const CLAUDE_MEMORY_TOOL = { type: "memory_20250818", name: "memory" } as const;
export const CLAUDE_MEMORY_BETA = "context-management-2025-06-27";

const ROOT = "/memories";

export type ClaudeMemoryCommand =
  | { command: "view"; path: string; view_range?: [number, number] }
  | { command: "create"; path: string; file_text: string }
  | { command: "str_replace"; path: string; old_str: string; new_str: string }
  | { command: "insert"; path: string; insert_line: number; insert_text: string }
  | { command: "delete"; path: string }
  | { command: "rename"; old_path: string; new_path: string };

export interface ClaudeMemoryOptions {
  user: string;
  /** Who writes. Default the lead agent `claude`; it cannot change what the user wrote (I5). */
  actor?: Actor;
}

/**
 * Returns the tool handler. It answers every command with text for the `tool_result`,
 * errors included, so the model can correct itself. Deleting a file archives its facts;
 * only the user can forget.
 */
export function claudeMemory(
  memory: Memory,
  opts: ClaudeMemoryOptions,
): (input: ClaudeMemoryCommand) => Promise<string> {
  const actor = opts.actor ?? { author: "lead", agentId: "claude" };
  const subject = opts.user;
  const bound = async () => {
    const own = await memory.users.get(subject);
    return own.mergedInto ?? own.id;
  };
  const read = async (path: string) => memory.read(path, { user: await bound() });
  const write = async (path: string, content: string, done: string) => {
    if (isJournalPath(path)) return `Error: ${ROOT}/${path} is read-only (it is rebuilt from the journal).`;
    const result = await memory.importFile(path, content, { user: await bound(), actor });
    if (!result.ok)
      return `Error: nothing was saved. Fix these lines and try again:\n${result.issues.join("\n")}\n\n${numbered(result.content)}`;
    return result.warning ? `${done}\nNote: ${result.warning}` : done;
  };
  const othersNotes = (path: string) => {
    const agent = relationshipAgent(path);
    return agent !== null && agent !== actor.agentId;
  };
  const exists = async (path: string) => (await memory.paths(subject)).includes(path);

  return async (input) => {
    try {
      const named = "old_path" in input ? [input.old_path, input.new_path] : [input.path];
      const refused = named.find((p) => typeof p === "string" && othersNotes(local(p)));
      if (refused) return `Error: the path ${refused} does not exist.`;
      switch (input.command) {
        case "view": {
          const path = local(input.path);
          if (path === "" || !path.endsWith(".md")) {
            const files = (await memory.export({ user: subject })).filter(
              (f) => !othersNotes(f.path) && (!path || f.path.startsWith(`${path}/`)),
            );
            if (!files.length && path) return `Error: the path ${input.path} does not exist.`;
            return [
              `Files in ${input.path || ROOT}. Each file has one fact per bullet under a ## heading for its kind (Identity, Attributes, Relationships, Preferences, Goals, ...). Keep the <!-- x:… --> comments when editing a line; leave them off new lines.`,
              ...files.map((f) => `${size(f.content)}\t${ROOT}/${f.path}`),
            ].join("\n");
          }
          if (path !== "MEMORY.md" && !(await exists(path))) return `Error: the path ${input.path} does not exist.`;
          const text = await read(path);
          return `Here's the content of ${input.path} with line numbers:\n${numbered(text, input.view_range)}`;
        }
        case "create": {
          const path = file(input.path);
          return await write(path, input.file_text, `File created successfully at: ${input.path}`);
        }
        case "str_replace": {
          const path = file(input.path);
          const text = await read(path);
          const count = text.split(input.old_str).length - 1;
          if (count === 0)
            return `Error: no replacement was performed; old_str did not appear verbatim in ${input.path}.`;
          if (count > 1)
            return `Error: no replacement was performed; old_str appears ${count} times in ${input.path}. Make it unique.`;
          return await write(
            path,
            text.replace(input.old_str, () => input.new_str),
            "The memory file has been edited.",
          );
        }
        case "insert": {
          const path = file(input.path);
          const lines = (await read(path)).split("\n");
          if (!Number.isInteger(input.insert_line) || input.insert_line < 0 || input.insert_line > lines.length) {
            return `Error: insert_line must be between 0 and ${lines.length}.`;
          }
          lines.splice(input.insert_line, 0, ...input.insert_text.replace(/\n$/, "").split("\n"));
          return await write(path, lines.join("\n"), `The text has been inserted at line ${input.insert_line}.`);
        }
        case "delete": {
          const path = file(input.path);
          if (isJournalPath(path)) return `Error: ${input.path} is read-only.`;
          const ids = await activeIds(memory, subject, path);
          if (!ids.length) return `Error: the path ${input.path} does not exist.`;
          for (const id of ids) await memory.facts.archive(id, "file deleted by the agent", actor);
          return `Deleted ${input.path}: its ${ids.length} fact${ids.length === 1 ? " was" : "s were"} archived.`;
        }
        case "rename": {
          const from = file(input.old_path);
          const to = file(input.new_path);
          if (isJournalPath(from) || isJournalPath(to)) return "Error: journal files are read-only.";
          if (await exists(to)) return `Error: ${input.new_path} already exists.`;
          const ids = await activeIds(memory, subject, from);
          if (!ids.length) return `Error: the path ${input.old_path} does not exist.`;
          for (const id of ids) await memory.facts.edit(id, { path: to }, actor);
          return `Renamed ${input.old_path} to ${input.new_path}.`;
        }
        default: {
          const cmd = (input as { command?: unknown }).command;
          const label = typeof cmd === "string" ? cmd : cmd === undefined ? "undefined" : JSON.stringify(cmd);
          return `Error: unknown command ${label}.`;
        }
      }
    } catch (err) {
      if (err instanceof XavierError) return `Error: ${err.message}`;
      throw err;
    }
  };
}

function local(path: string): string {
  const p = path.replace(/\/+$/, "");
  if (p === ROOT) return "";
  if (!p.startsWith(`${ROOT}/`) || p.split("/").some((s) => s === ".." || s === ".")) throw new PathError(path);
  return p.slice(ROOT.length + 1);
}

function file(path: string): string {
  const p = local(path);
  if (!p.endsWith(".md")) throw new PathError(path, "memory files end in .md");
  return p;
}

class PathError extends XavierError {
  constructor(path: string, why = `paths start with ${ROOT}/`) {
    super("invalid", `${path}: ${why}`);
  }
}

async function activeIds(memory: Memory, subject: string, path: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await memory.browse({
      user: subject,
      path,
      status: "active",
      cursor,
      limit: 200,
    });
    ids.push(...page.items.map((i) => i.id));
    cursor = page.cursor;
  } while (cursor);
  return ids;
}

function numbered(text: string, range?: [number, number]): string {
  const lines = text.split("\n");
  const [start, end] = range ? [Math.max(1, range[0]), range[1] === -1 ? lines.length : range[1]] : [1, lines.length];
  return lines
    .slice(start - 1, end)
    .map((l, i) => `${String(start + i).padStart(6)}\t${l}`)
    .join("\n");
}

function size(text: string): string {
  const n = new TextEncoder().encode(text).length;
  return n < 1024 ? `${n}B` : `${(n / 1024).toFixed(1)}K`;
}
