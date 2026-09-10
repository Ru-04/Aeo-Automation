import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      ".build/**",
      "node_modules/**",
      "profiles/**",
      "runs/**",
      ".playwright-mcp/**",
      ".claude/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({
    ...config,
    files: ["src/**/*.ts", "tests/**/*.ts"],
  })),
  {
    files: ["src/**/*.ts", "tests/**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-confusing-void-expression": "error",
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: {
      "@typescript-eslint/no-floating-promises": "off",
      "@typescript-eslint/no-confusing-void-expression": "off",
    },
  },
  {
    // The Desktop Extension bridge. Plain ESM with no dependencies and no build
    // step, on purpose: it ships inside the .mcpb exactly as written here, so
    // anyone who installs it can read the whole of what handles their token.
    // It is linted -- new code does not join the untyped-scripts backlog -- but
    // it is not type-checked against the project, because it is not part of it.
    files: ["extension/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: {
        process: "readonly",
        console: "readonly",
        globalThis: "readonly",
        fetch: "readonly",
        URL: "readonly",
        TextEncoder: "readonly",
      },
    },
  },
);
