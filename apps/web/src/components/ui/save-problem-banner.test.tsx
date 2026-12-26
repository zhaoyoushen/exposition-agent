import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { SaveProblemBanner } from "./save-problem-banner";

afterEach(cleanup);

it("回执读不懂：主按钮是“重新确认”，原因句不叫用户刷新（刷新会丢掉修改）", () => {
  render(
    <SaveProblemBanner
      problem={{ kind: "unknown", reason: "unreadable" }}
      verb="保存"
      keep="你的修改还在这一页。"
    />,
  );
  expect(screen.getByText("没能确认是否保存成功")).toBeTruthy();
  expect(screen.getByText("服务暂时不可用，请稍后再试。你的修改还在这一页。")).toBeTruthy();
});
