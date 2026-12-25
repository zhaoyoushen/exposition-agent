import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * EA-SEC-07：Next.js 把 /api/v1 转发给后端时带着用户令牌，这一步不能经过代理。
 * Node 只有设了 NODE_USE_ENV_PROXY（或 --use-env-proxy）才读 HTTP_PROXY 等变量，所以镜像和启动命令里不能出现。
 * Compose 文件的同类检查在 backend/tests/test_outbound_guard.py。
 */
describe("web 容器不读代理变量", () => {
  it.each(["Dockerfile", "package.json", "next.config.ts"])("%s", (file) => {
    expect(readFileSync(file, "utf8")).not.toMatch(/use[-_]env[-_]proxy/i);
  });
});
