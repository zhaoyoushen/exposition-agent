import { expect, test } from "vitest";
import { sourcesLabel } from "./card-conflicts";

test("看原文：按录音、打字、名片的顺序写数量，没有的不写", () => {
  expect(sourcesLabel(["card", "voice"])).toBe("录音 1 段 · 名片 1 张");
  expect(sourcesLabel(["text", "card", "text"])).toBe("打字 2 条 · 名片 1 张");
});

test("旧服务器没有采集方式：只写条数", () => {
  expect(sourcesLabel([undefined, "voice"])).toBe("2 条记录");
});
