import { describe, expect, it } from "vitest";
import { ApiError } from "./api-client";
import { failureCause, isRejection, readFailureText } from "./request-failure";

/** 页面直接调用接口收到 429：按“服务暂时不可用”处理，不当成明确的拒绝（架构师 PR A 规则 4）。 */
describe("429 和 503 一样是暂时失败", () => {
  it.each([429, 503])("%i", (status) => {
    const error = new ApiError("服务器原文", status);
    expect(isRejection(error)).toBe(false);
    expect(failureCause(error)).toBe("server");
    expect(readFailureText(error)).toBe("服务暂时不可用，请稍后再试。");
  });

  it("其他 4xx 照旧是明确的拒绝，显示服务器给的原因", () => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
      const error = new ApiError("业务原因", status);
      expect(isRejection(error)).toBe(true);
      expect(readFailureText(error)).toBe("业务原因");
    }
  });
});
