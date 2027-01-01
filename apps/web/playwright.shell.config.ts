import { defineConfig } from "@playwright/test";
import base, { e2ePorts } from "./playwright.config";

const shellOrigin = `http://127.0.0.1:${e2ePorts.shell}`;

/**
 * 已登录外壳的浏览器测试和截图（EA-16）：只启动 Next.js 开发服务器（默认 3101 端口，E2E_SHELL_PORT 可改），不启动后端和 Supabase。
 * 测试在浏览器里拦截 /api/v1 和 /auth/v1，返回固定的替身数据（tests/app-shell.spec.ts），
 * 所以它验证的是“外壳的布局、导航、状态和跳转”，不验证真实接口；真实链路由 auth-workspace、
 * leads-workflow 等需要本地 Supabase 的测试覆盖。
 * Supabase 地址指向一个没有服务的端口：任何漏拦的请求都会失败，而不是悄悄访问真实服务。
 */
export default defineConfig({
  ...base,
  testMatch: [
    "external-apps.spec.ts",
    "app-shell.spec.ts",
    "processing-states.spec.ts",
    "draft-review.spec.ts",
    "followup-email.spec.ts",
  ],
  testIgnore: [],
  forbidOnly: !!process.env.CI,
  use: { ...base.use, baseURL: shellOrigin },
  webServer: [
    {
      command: `npm run dev -- --port ${e2ePorts.shell}`,
      env: {
        BACKEND_ORIGIN: "http://127.0.0.1:9",
        NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54399",
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "shell-test-publishable-key",
      },
      url: shellOrigin,
      timeout: 120_000,
      reuseExistingServer: false,
    },
  ],
});
