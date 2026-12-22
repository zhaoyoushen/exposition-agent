import { defineConfig, devices } from "@playwright/test";

/** M0 的少量端到端测试：自己启动独立端口，避免操作用户手动启动的服务。 */
export default defineConfig({
  testDir: "./tests",
  testIgnore: ["leads-workflow.spec.ts", "audio-auto-process.spec.ts", "app-shell.spec.ts"],
  // 开发服务器会改写 next-env.d.ts 和 AGENTS.md；跑完后恢复，防止误提交（scripts/restore-generated.mjs）。
  globalTeardown: "./scripts/restore-generated.mjs",
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  use: {
    baseURL: "http://127.0.0.1:3100",
    trace: "retain-on-failure",
  },
  projects: [{ name: "edge", use: { ...devices["Desktop Edge"], channel: "msedge" } }],
  webServer: [
    {
      command: "python -m uvicorn app.main:app --app-dir src --host 127.0.0.1 --port 8100",
      cwd: "../../backend",
      url: "http://127.0.0.1:8100/api/v1/health",
      reuseExistingServer: false,
    },
    {
      command: "npm run dev -- --port 3100",
      env: { BACKEND_ORIGIN: "http://127.0.0.1:8100" },
      url: "http://127.0.0.1:3100",
      timeout: 120_000,
      reuseExistingServer: false,
    },
  ],
});
