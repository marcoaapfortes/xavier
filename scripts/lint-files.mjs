import { spawnSync } from "node:child_process";

const files = process.argv.slice(2);
const run = (command, args) => spawnSync(command, [...args, ...files], { stdio: "inherit" }).status ?? 1;

if (files.length) {
  const formatted = run("biome", ["format", "--write", "--no-errors-on-unmatched"]);
  const linted = run("eslint", ["--fix", "--prune-suppressions", "--no-warn-ignored"]);
  process.exit(formatted || linted);
}
