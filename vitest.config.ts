import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/node/**/*.test.ts"], env: { XAVIER_EMBED: "off" } },
});
