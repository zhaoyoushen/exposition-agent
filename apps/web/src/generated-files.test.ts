import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/*
 * 守护：`next dev` 以前会改写两个受版本管理的文件，改写被误提交过两次（EA-16 QA）。现在的做法：
 * - AGENTS.md：next.config.ts 设了 `agentRules: false`，Next 不再写它；文件改为手写，不带 Next 的标记。
 *   标记要是回来了，说明有人重新打开了这个功能并把生成的内容提交了；关着的时候 next dev 还会把标记之间的内容删掉。
 * - next-env.d.ts：不进版本库（apps/web/.gitignore），`npm run typecheck` 先用 next typegen 生成。
 */
// vitest 在 apps/web 下运行（package.json 所在目录）。
const read = (name: string) => readFileSync(path.resolve(process.cwd(), name), "utf8");

describe("next dev 不再改写受版本管理的文件", () => {
  it("next.config.ts 关掉了 agentRules", () => {
    expect(read("next.config.ts")).toMatch(/^\s*agentRules: false,$/m);
  });

  it("AGENTS.md 是手写的：有说明，没有 Next 的标记", () => {
    const text = read("AGENTS.md");
    expect(text).toMatch(/^# This is NOT the Next.js you know$/m);
    expect(text).not.toContain("nextjs-agent-rules -->");
    expect(text).not.toContain("nextjs-agent-feedback -->");
  });

  it("next-env.d.ts 被 git 忽略，typecheck 先生成它", () => {
    expect(read(".gitignore")).toMatch(/^next-env\.d\.ts$/m);
    expect(JSON.parse(read("package.json")).scripts.typecheck).toBe("next typegen && tsc --noEmit");
  });
});
