import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

/*
 * 记录首页“刚刚记的”下面那一行：手机上的内容还没读出来或读不出来时，不能说
 * “这台手机上没有没上传的内容。”（和顶部胶囊同一条规则）。只替换外壳、本机队列和接口。
 */
let queue: Record<string, unknown>;
vi.mock("../device/device-queue", () => ({ useDeviceQueue: () => queue }));
const fair = { id: "fair-1", name: "法兰克福春季家居展", timezone: "Europe/Berlin" };
vi.mock("../shell/shell-provider", () => ({
  useShell: () => ({ me: { user_id: "user-1" }, offline: false, current: fair }),
}));
vi.mock("../shell/shell-gate", () => ({
  WithCurrentExhibition: ({ children }: { children: (value: typeof fair) => React.ReactNode }) =>
    children(fair),
}));
vi.mock("./capture-flow", () => ({ CaptureFlow: () => null }));
vi.mock("./card-capture", () => ({ CardCapture: () => null, CardSavedPage: () => null }));
vi.mock("@/lib/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/api-client")>()),
  apiRequest: async () => ({ recorded_today: 0, needs_action: 0, confirmed: 0 }),
}));
vi.mock("@/lib/local-queue/store", () => ({
  getMeta: async () => null,
  setMeta: async () => undefined,
}));
const { RecordHome } = await import("./record-home");

afterEach(cleanup);

const REST = "记下的客户转写好后会出现在“待处理”里。";
it.each([
  ["还没读出来", { ready: false, unavailable: false }, REST],
  ["读不出来", { ready: true, unavailable: true }, REST],
  ["读出来是空的", { ready: true, unavailable: false }, `这台手机上没有没上传的内容。${REST}`],
])("%s", async (_name, state, line) => {
  queue = { items: [], online: true, inFlight: null, recovered: null, ...state };
  render(<RecordHome />);
  expect((await screen.findByText(/出现在“待处理”里/)).textContent).toBe(line);
});
