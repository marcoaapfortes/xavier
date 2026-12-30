const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/** Time-sortable id: `<prefix>_<ms base36><10 random base36 chars>`. */
export function newId(prefix: string, at: Date = new Date()): string {
  const time = at.getTime().toString(36).padStart(9, "0");
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let rand = "";
  for (const b of bytes) rand += ID_ALPHABET.charAt(b % 36);
  return `${prefix}_${time}${rand}`;
}

export function randomHex(bytes: number): string {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** The text used for exact-duplicate detection: case, width, spacing and end punctuation don't count. */
export function normalizeText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!;,\s]+$/u, "");
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return toHex(new Uint8Array(digest));
}

export async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return toHex(new Uint8Array(sig));
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** Binds a list as a single parameter: `id IN (SELECT value FROM json_each(?))`. Keeps D1's bound-parameter limit out of reach. */
export function jsonList(values: Iterable<string>): string {
  return JSON.stringify([...values]);
}

export function parseJsonArray(value: unknown): string[] {
  if (typeof value !== "string" || value === "") return [];
  const parsed: unknown = JSON.parse(value);
  return Array.isArray(parsed) ? parsed.map(String) : [];
}

/** Rough token estimate (≈4 characters per token) used for budgets. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
