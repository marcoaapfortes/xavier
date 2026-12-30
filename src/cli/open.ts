import { readFileSync } from "node:fs";

const manifest = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
export const VERSION = (JSON.parse(manifest) as { version: string }).version;

export function fail(message: string): number {
  console.error(message);
  return 1;
}
