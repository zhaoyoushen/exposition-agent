import { defineConfig, devices } from "@playwright/test";

/**
 * e2e 用的端口。默认值就是原来写死的 8100（后端）、3100（前端）、3101（外壳测试的前端）；
 * 设置 E2E_BACKEND_PORT / E2E_WEB_PORT / E2E_SHELL_PORT 可以换端口，让两套 e2e 同时在一台电脑上跑
 * （例如两个 git worktree）。三个 playwright.*.config.ts 都从这里取，不各自写数字。
 * 注意：需要邮件确认的测试会跳回前端的 /auth/callback，Supabase 只允许 config.toml 里
 * additional_redirect_urls 列出的地址；换了 E2E_WEB_PORT 时，所用的 Supabase 栈也要允许这个端口。
 */
export const e2ePorts = {
  backend: process.env.E2E_BACKEND_PORT || "8100",
  web: process.env.E2E_WEB_PORT || "3100",
  shell: process.env.E2E_SHELL_PORT || "3101",
};
export const backendOrigin = `http://127.0.0.1:${e2ePorts.backend}`;
export const webOrigin = `http://127.0.0.1:${e2ePorts.web}`;

/** M0 的少量端到端测试：自己启动独立端口，避免操作用户手动启动的服务。 */
export default defineConfig({
  testDir: "./tests",
  testIgnore: [
    "leads-workflow.spec.ts",
    "audio-auto-process.spec.ts",
    "app-shell.spec.ts",
    "processing-states.spec.ts",
    "draft-review.spec.ts",
    "followup-email.spec.ts",
    "queue-nul.spec.ts",
    "leave-back.spec.ts",
    // 邀请流程的端到端测试由 playwright.invites.config.ts 单独运行（多浏览器项目、测试账号清理）。
    "team-invites*.spec.ts",
    // Data API 关闭的真实栈检查也由它运行（同一个栈、同一套清理）。
    "data-api-off.spec.ts",
    // EA-08 手机本地队列的替身测试由 playwright.ea08.config.ts 单独运行（两个手机项目）。
    "ea08-*.spec.ts",
  ],
  // 开发服务器会改写 next-env.d.ts 和 AGENTS.md；跑完后恢复，防止误提交（scripts/restore-generated.mjs）。
  globalTeardown: "./scripts/restore-generated.mjs",
  // CI 上误提交的 test.only 会让只跑那一个测试还显示通过；有 test.only 时直接失败。
  forbidOnly: !!process.env.CI,
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  use: {
    baseURL: webOrigin,
    trace: "retain-on-failure",
  },
  projects: [{ name: "edge", use: { ...devices["Desktop Edge"], channel: "msedge" } }],
  webServer: [
    {
      command: `python -m uvicorn app.main:app --app-dir src --host 127.0.0.1 --port ${e2ePorts.backend}`,
      cwd: "../../backend",
      url: `${backendOrigin}/api/v1/health`,
      reuseExistingServer: false,
    },
    {
      command: `npm run dev -- --port ${e2ePorts.web}`,
      env: { BACKEND_ORIGIN: backendOrigin },
      url: webOrigin,
      timeout: 120_000,
      reuseExistingServer: false,
    },
  ],
});
