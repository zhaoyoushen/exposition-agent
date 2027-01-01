import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTypescript,
  {
    // 直接用 Playwright 的 test 会绕过“不打开本机程序”的拦截（tests/support/test.ts，EA-TEST-01）。
    files: ["tests/**/*.spec.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { name: "@playwright/test", message: "从 ./support/test 取 test、expect 和类型。" },
      ],
    },
  },
  globalIgnores(["**/.next/**", "next-env.d.ts", "playwright-report/**", "test-results/**"]),
]);
