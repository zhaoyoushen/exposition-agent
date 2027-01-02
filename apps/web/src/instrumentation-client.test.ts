import { expect, it, vi } from "vitest";

/*
 * 这一行要是没了，别的都照常，只有极快连按两次后退会丢字，而且只有 Chromium 会（EA-DEVICE-06）。
 * CI 不跑 ea08 浏览器测试，所以在这里守住。
 */
it("Next 启动之前就开始监听后退：之后注册的路由看不到打字屏留住的那次后退", async () => {
  const add = vi.spyOn(window, "addEventListener");
  await import("./instrumentation-client");
  expect(add.mock.calls.filter(([type]) => type === "popstate")).toHaveLength(1);

  const { stayLeaving, stayOnBack } = await import("./components/ui/use-stay-on-back");
  window.history.pushState(null, "", "/previous");
  window.history.pushState(null, "", "/opener");
  const seen: string[] = [];
  window.addEventListener("popstate", () => void seen.push(window.location.pathname));
  const release = stayOnBack({ keepPage: true });
  window.history.go(-2);
  await vi.waitFor(() => expect(seen).toEqual(["/opener"]));
  release();
  await stayLeaving();
});
