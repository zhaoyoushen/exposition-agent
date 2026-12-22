import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/*
 * 守护：`next dev` 会改写 next-env.d.ts 和 AGENTS.md，这两份改写不能提交（EA-16 QA 发现两次误提交）。
 * 本地跑过开发服务器后这里失败时，执行 `npm run restore-generated`（Playwright 跑完会自动恢复）。
 */
// vitest 在 apps/web 下运行（package.json 所在目录）。
const read = (name: string) => readFileSync(path.resolve(process.cwd(), name), "utf8");

describe("受版本管理、会被 next dev 改写的文件", () => {
  it("next-env.d.ts 是 build 版本（.next/types，不是 .next/dev/types）", () => {
    const text = read("next-env.d.ts");
    expect(text).toContain('import "./.next/types/routes.d.ts";');
    expect(text).not.toContain(".next/dev/types");
  });

  it("AGENTS.md 的标题是仓库版本（一级标题）", () => {
    expect(read("AGENTS.md")).toMatch(/^# This is NOT the Next.js you know$/m);
  });
});
