import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * EA-20 第 7、8 条：新建展会和展会设置的表单校验（tokens.md §6）和带回执的保存（states.md §7）。
 * 只替换接口（apiRequest）、外壳（useShell）和路由；表单、回执工具都是真的。
 */

type Call = { path: string; method: string; body: Record<string, unknown> | null };
const calls: Call[] = [];
type Handler = (call: Call) => unknown;
let handlers: Record<string, Handler[]> = {};

class FakeApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly requestId?: string,
    public readonly code?: string,
  ) {
    super(message);
  }
}

vi.mock("@/lib/api-client", () => ({
  ApiError: FakeApiError,
  apiRequest: vi.fn(async (path: string, init: RequestInit = {}) => {
    const call: Call = {
      path,
      method: (init.method ?? "GET").toUpperCase(),
      body: init.body ? JSON.parse(String(init.body)) : null,
    };
    calls.push(call);
    // 路径里的 UUID 换成 :id，方便按接口登记回应。
    const key = `${call.method} ${path.split("?")[0].replace(/[0-9a-f-]{36}$/, ":id")}`;
    const next = handlers[key]?.shift();
    if (!next) throw new Error(`unexpected ${call.method} ${path}`);
    return next(call);
  }),
}));

const router = { push: vi.fn(), replace: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const shell = { upsertExhibition: vi.fn(), switchExhibition: vi.fn(async () => true) };
vi.mock("../shell/shell-provider", () => ({ useShell: () => shell }));
vi.mock("../shell/app-page", () => ({
  AppPage: ({ children, footer }: { children: React.ReactNode; footer?: React.ReactNode }) => (
    <div>
      <main>{children}</main>
      {footer}
    </div>
  ),
  BackBar: () => null,
}));

const { EditExhibition, NewExhibition } = await import("./exhibition-editor");
const { ApiError } = await import("@/lib/api-client");

function on(key: string, ...items: Handler[]) {
  (handlers[key] ??= []).push(...items);
}
const fail =
  (status: number, message = "x") =>
  () => {
    throw new ApiError(message, status);
  };
const posts = () => calls.filter((c) => c.method === "POST" && c.path === "/exhibitions");

beforeEach(() => {
  calls.length = 0;
  handlers = {};
  router.push.mockClear();
  shell.switchExhibition.mockClear();
  shell.upsertExhibition.mockClear();
});
afterEach(cleanup);

async function fillValid() {
  await userEvent.type(screen.getByLabelText("展会名称"), "巴黎秋季采购展");
}

describe("新建展会", () => {
  it("不用浏览器气泡：空名称提交时字段下面提示，焦点到名称，不发请求；输入后马上去掉", async () => {
    render(<NewExhibition />);
    const name = screen.getByLabelText("展会名称");
    expect(name.closest("form")?.noValidate).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "创建展会" }));
    expect(screen.getByText("请填写展会名称")).toBeTruthy();
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(name);
    expect(posts()).toHaveLength(0);
    // 失去焦点不动出错说明；输入改对后马上去掉。
    fireEvent.blur(name);
    expect(screen.getByText("请填写展会名称")).toBeTruthy();
    await userEvent.type(name, "A");
    expect(screen.queryByText("请填写展会名称")).toBeNull();
  });

  it("创建被拒绝、回答读不懂：不叫用户刷新，填的内容还在", async () => {
    on("POST /exhibitions", fail(403, "出了点问题，请刷新页面再试。"));
    render(<NewExhibition />);
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: "创建展会" }));
    expect(await screen.findByText("服务暂时不可用，请稍后再试。")).toBeTruthy();
    expect(document.body.textContent).not.toContain("刷新");
    expect(screen.getByLabelText<HTMLInputElement>("展会名称").value).toBe("巴黎秋季采购展");
  });

  it("结束日期早于开始日期：红边在结束日期，说明在这一行下面", async () => {
    render(<NewExhibition />);
    await fillValid();
    fireEvent.input(screen.getByLabelText("开始日期"), { target: { value: "2026-09-12" } });
    fireEvent.input(screen.getByLabelText("结束日期"), { target: { value: "2026-09-10" } });
    await userEvent.click(screen.getByRole("button", { name: "创建展会" }));
    const end = screen.getByLabelText("结束日期");
    expect(end.getAttribute("aria-invalid")).toBe("true");
    const error = screen.getByText("结束日期不能早于开始日期");
    expect(end.getAttribute("aria-describedby")).toBe(error.closest("p")?.id);
    expect(posts()).toHaveLength(0);
  });

  it("名称超过 120 个字：输入时就写明上限和超出的数量，不截断", async () => {
    render(<NewExhibition />);
    const name = screen.getByLabelText("展会名称") as HTMLInputElement;
    fireEvent.input(name, { target: { value: "展".repeat(125) } });
    expect(screen.getByText("最多 120 个字，现在多了 5 个。")).toBeTruthy();
    expect(name.value).toHaveLength(125);
  });

  it("没有回应 → 按编号（= 展会 id）查询；已处理 → 读取这个展会、设为当前、进入记录", async () => {
    on("POST /exhibitions", fail(0, "网络不通"));
    on("POST /sync/receipts", (call) => ({ accepted: call.body?.client_ids }));
    on("GET /exhibitions/:id", (call) => ({
      id: call.path.split("/").pop(),
      name: "巴黎秋季采购展",
    }));
    render(<NewExhibition />);
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: "创建展会" }));
    const id = String(posts()[0]?.body?.id);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/record"));
    expect(shell.switchExhibition).toHaveBeenCalledWith(id);
    expect(calls.find((c) => c.path === "/sync/receipts")?.body?.client_ids).toEqual([id]);
    expect(calls.some((c) => c.method === "GET" && c.path === `/exhibitions/${id}`)).toBe(true);
    expect(posts()).toHaveLength(1);
  });

  it("查询也失败 → “没能确认是否建成功”，主按钮“重新确认”，再点只查询；确认没建 → “没建成功”，重试用同一个 id", async () => {
    on("POST /exhibitions", fail(503), (call) => ({ id: call.body?.id, name: "x" }));
    on("POST /sync/receipts", fail(0, "连接超时，请检查后端状态后重试。"), () => ({
      accepted: [],
    }));
    render(<NewExhibition />);
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: "创建展会" }));
    expect(await screen.findByText("没能确认是否建成功")).toBeTruthy();
    expect(screen.getByText(/连接超时，请重新确认。填的内容还在。/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "重新确认" }));
    expect(await screen.findByText("没建成功，请再试一次。")).toBeTruthy();
    expect(posts()).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "创建展会" }));
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/record"));
    const [first, second] = posts();
    expect(second.body?.id).toBe(first.body?.id);
  });

  it("明确的拒绝：横幅显示服务器的原因，不查询", async () => {
    on("POST /exhibitions", fail(409, "这个提交标识已用于另一个操作。"));
    render(<NewExhibition />);
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: "创建展会" }));
    expect(await screen.findByText("这个提交标识已用于另一个操作。")).toBeTruthy();
    expect(calls.some((c) => c.path === "/sync/receipts")).toBe(false);
  });
});

/*
 * 外壳收到 `upsertExhibition` 就会把日期写进手机上的副本，断网打开时按它选展会。没有确认存到服务器的
 * 日期不能交出去（QA 2027-01-01）。
 */
describe("展会设置：确认存下了才交给外壳", () => {
  const ID = "e1a0c0de-0000-4000-8000-000000000011";
  const OLD = {
    id: ID,
    name: "柏林甲展",
    timezone: "Europe/Berlin",
    start_date: "2026-09-08",
    end_date: "2026-09-10",
    default_owner_name: null,
    can_edit: true,
  };
  const EXTENDED = { ...OLD, end_date: "2026-09-12" };
  const SAVE = "PATCH /exhibitions/:id";
  async function extend() {
    on("GET /exhibitions/:id", () => OLD);
    render(<EditExhibition exhibitionId={ID} />);
    fireEvent.input(await screen.findByLabelText("结束日期"), {
      target: { value: EXTENDED.end_date },
    });
    await userEvent.click(screen.getByRole("button", { name: "保存设置" }));
  }

  it("保存成功：交出服务器回的那一份", async () => {
    on(SAVE, () => EXTENDED);
    await extend();
    expect(await screen.findByText("展会设置已保存。")).toBeTruthy();
    expect(shell.upsertExhibition.mock.calls).toEqual([[EXTENDED]]);
  });

  it("服务器拒绝：不交", async () => {
    on(SAVE, fail(409, "这个提交标识已用于另一个操作。"));
    await extend();
    expect(await screen.findByText("这个提交标识已用于另一个操作。")).toBeTruthy();
    expect(shell.upsertExhibition).not.toHaveBeenCalled();
  });

  it("没有回应，查到没有处理：不交", async () => {
    on(SAVE, fail(0));
    on("POST /sync/receipts", () => ({ accepted: [] }));
    await extend();
    expect(await screen.findByText(/没保存成功，请再试一次/)).toBeTruthy();
    expect(shell.upsertExhibition).not.toHaveBeenCalled();
  });

  it("没有回应，也确认不了：不交；重新确认查到已处理，才交重新读到的那一份", async () => {
    on(SAVE, fail(0));
    on("POST /sync/receipts", fail(0), (call) => ({ accepted: call.body?.client_ids }));
    await extend();
    const again = await screen.findByRole("button", { name: "重新确认" });
    expect(shell.upsertExhibition).not.toHaveBeenCalled();
    on("GET /exhibitions/:id", () => EXTENDED);
    await userEvent.click(again);
    expect(await screen.findByText("展会设置已保存。")).toBeTruthy();
    expect(shell.upsertExhibition.mock.calls).toEqual([[EXTENDED]]);
  });
});

describe("新建展会：等结果时用户已经离开（EA-DEVICE-07）", () => {
  afterEach(() => window.history.replaceState(null, "", "/"));

  /** 提交后停在等服务器；返回“服务器建好了”。 */
  async function startCreate() {
    let created!: () => void;
    on(
      "POST /exhibitions",
      (call) => new Promise((ok) => (created = () => ok({ ...call.body, id: "new-1" }))),
    );
    render(<NewExhibition />);
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: "创建展会" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    return () => act(async () => created());
  }

  it("对照：还在这一页，照常去“记录”", async () => {
    await (
      await startCreate()
    )();
    expect(router.push.mock.calls).toEqual([["/record"]]);
  });

  it.each([
    ["页面已经换掉", cleanup],
    ["地址已经变了", () => window.history.replaceState(null, "", "/leads")],
  ])("%s：不跳转；展会照样进清单、设为当前展会", async (_name, leave) => {
    const succeed = await startCreate();
    leave();
    await succeed();
    expect(router.push).not.toHaveBeenCalled();
    expect(shell.upsertExhibition).toHaveBeenCalledWith(expect.objectContaining({ id: "new-1" }));
    expect(shell.switchExhibition).toHaveBeenCalledWith("new-1");
  });
});
