/** 录音写入方式和格式的选择（EA-DEVICE-04，架构师定）：没有确认是 Chromium 的一律停止时整段写。 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordingMime, recordingWriteMode } from "./recording-mode";

const only =
  (...types: string[]) =>
  (mime: string) =>
    types.some((type) => mime.startsWith(type));
const all = only("audio/webm", "audio/mp4", "audio/ogg");

/** 浏览器自己给的两样东西：`MediaRecorder` 支持的格式、有没有 `userAgentData`。 */
function browser(isTypeSupported: (mime: string) => boolean, userAgentData?: object) {
  vi.stubGlobal("MediaRecorder", { isTypeSupported });
  vi.stubGlobal("navigator", userAgentData ? { userAgentData } : {});
}

afterEach(() => vi.unstubAllGlobals());

describe("录音写入方式和格式", () => {
  it("支持 webm 但没有 userAgentData（iOS 18.4 起的 Safari）：整段写，用 mp4", () => {
    browser(all);
    expect(recordingWriteMode()).toBe("on_stop");
    expect(recordingMime("on_stop")).toBe("audio/mp4");
  });

  it("Chromium：每秒一块，同时支持 mp4 也先用 webm", () => {
    browser(all, { mobile: true });
    expect(recordingWriteMode()).toBe("chunked");
    expect(recordingMime("chunked")).toBe("audio/webm;codecs=opus");
  });

  it("Chromium 但不支持 webm：整段写", () => {
    browser(only("audio/mp4"), { mobile: true });
    expect(recordingWriteMode()).toBe("on_stop");
  });

  it("整段写时没有 mp4 就用 webm，再没有用 ogg，都没有交给浏览器决定", () => {
    expect(recordingMime("on_stop", only("audio/webm", "audio/ogg"))).toBe(
      "audio/webm;codecs=opus",
    );
    expect(recordingMime("on_stop", only("audio/ogg"))).toBe("audio/ogg;codecs=opus");
    expect(recordingMime("on_stop", only())).toBe("");
  });
});
