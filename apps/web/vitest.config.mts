import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * 组件单元测试（EA-15）。只跑 src 下的 *.test.ts(x)；tests/ 目录归 Playwright 端到端测试。
 * jsdom 模拟浏览器 DOM，足够检查结构、属性和可访问性名称；
 * 真实焦点、模态和 Esc 行为放在 tests/ui-preview.spec.ts 里用真实浏览器验证。
 */
export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
