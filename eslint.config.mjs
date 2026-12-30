import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

const typescript = ["**/*.{ts,mts}"];
const javascript = ["**/*.{js,mjs,cjs}"];
const toolDirective = /^\s*(?:eslint|@ts-|@vite-ignore|@vitest-environment|\/ <reference)/;

const isExportedJSDoc = (sourceCode, comment) => {
  if (comment.type !== "Block" || !comment.value.startsWith("*")) return false;
  const nextToken = sourceCode.getTokenAfter(comment, { includeComments: false });
  if (!nextToken) return false;
  let node = sourceCode.getNodeByRangeIndex(nextToken.range[0]);
  while (node) {
    if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") return true;
    if (
      node.type === "BlockStatement" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      return false;
    }
    node = node.parent;
  }
  return false;
};

const noInlineComments = {
  meta: {
    type: "suggestion",
    schema: [],
    messages: {
      comment:
        "No inline comments: say it with names, types and tests. Only JSDoc on exported APIs and tool directives are allowed.",
    },
  },
  create: (context) => ({
    Program: () => {
      const { sourceCode } = context;
      for (const comment of sourceCode.getAllComments()) {
        if (comment.type !== "Shebang" && !toolDirective.test(comment.value) && !isExportedJSDoc(sourceCode, comment)) {
          context.report({ loc: comment.loc, messageId: "comment" });
        }
      }
    },
  }),
};

const runtimeApis = {
  group: ["node:*", "bun:*", "bun"],
  message: "Core modules must use web-standard APIs only; isolate Node/Bun APIs to cli.ts and fs-mirror.ts.",
};

const cliAndEval = {
  group: ["**/cli.js", "**/cli", "**/eval/*", "**/eval/**"],
  message: "Core runtime modules must not import CLI or eval code.",
};

export default defineConfig([
  { files: typescript, extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked] },
  {
    files: typescript,
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/consistent-type-definitions": "off",
      "@typescript-eslint/no-confusing-void-expression": ["error", { ignoreArrowShorthand: true }],
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "@typescript-eslint/switch-exhaustiveness-check": "error",
    },
  },
  { files: javascript, extends: [tseslint.configs.disableTypeChecked] },
  {
    plugins: { local: { rules: { "no-inline-comments": noInlineComments } } },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      "local/no-inline-comments": "error",
      "max-lines": ["error", { max: 300 }],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: [
      "src/cli.ts",
      "src/cli/**/*.ts",
      "src/integrations/fs-mirror.ts",
      "src/integrations/ai-sdk.ts",
      "src/integrations/transformers.ts",
      "src/eval/**/*.ts",
    ],
    rules: {
      "no-restricted-imports": ["error", { patterns: [runtimeApis, cliAndEval] }],
    },
  },
  {
    files: ["src/adapters/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            runtimeApis,
            {
              group: ["better-sqlite3", "@libsql/client", "@cloudflare/*"],
              message: "Adapters must stay dependency-free using structural types.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/integrations/ai-sdk.ts", "src/integrations/transformers.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [runtimeApis, cliAndEval] }],
    },
  },
  globalIgnores(["dist/**", "node_modules/**", "src/**/*.generated.ts"]),
]);
