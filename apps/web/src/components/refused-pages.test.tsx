import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useSyncExternalStore, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";

/*
 * 登录被明确拒绝时，要传服务器的页面（EA-M1A-04，Designer login-refused.md）：改过的内容留在原处、能选中
 * 复制、不能再改也不能提交；底部只剩黄色横幅和“去登录”。外壳、路由、接口是替身，六个页面是真的。
 */
type Shell = Record<string, unknown> & { refused: boolean };
const goLogin = vi.fn();
const FAIR = {
  id: "fair-1",
  name: "春季展",
  timezone: "Europe/Berlin",
  start_date: "2026-03-11",
  end_date: null,
  default_owner_name: null,
  can_edit: true,
};
const ready: Shell = {
  status: "ready",
  current: FAIR,
  exhibitions: [FAIR],
  me: { user_id: "user-1" },
  userId: "user-1",
  offline: false,
  refused: false,
  goLogin,
  switchExhibition: async () => true,
  upsertExhibition: () => undefined,
  noteSenderName: () => undefined,
};
const shell = { state: ready, listeners: new Set<() => void>() };
const refuse = () =>
  act(async () => {
    shell.state = { ...shell.state, refused: true };
    for (const listener of shell.listeners) listener();
  });
vi.mock("./shell/shell-provider", () => ({
  useShell: () =>
    useSyncExternalStore(
      (listener) => {
        shell.listeners.add(listener);
        return () => void shell.listeners.delete(listener);
      },
      () => shell.state,
    ),
}));
const router = { push: vi.fn(), replace: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/x",
}));
vi.mock("./leads/lead-append", () => ({
  LeadAppend: () => null,
  LeadAppendLayer: () => null,
  useLeadAppend: () => ({ isOpen: () => false }),
}));
const api = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>();
vi.mock("@/lib/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/api-client")>()),
  apiRequest: (path: string, init?: RequestInit) => api(path, init),
}));
const { ReviewScreen } = await import("./inbox/review-page");
const { LeadDetail } = await import("./lead-detail");
const { EditExhibition, NewExhibition } = await import("./exhibitions/exhibition-editor");
const { CompanyPage } = await import("./me/company-page");
const { SenderPage } = await import("./me/sender-page");
const { Onboarding } = await import("./onboarding/onboarding");
const { leadFields } = await import("@/lib/lead-fields");

const LEAD = {
  id: "lead-1",
  exhibition_id: FAIR.id,
  exhibition_name: FAIR.name,
  exhibition_timezone: FAIR.timezone,
  conversation_id: "c-1",
  version: 0,
  confirmed_data: null,
  recorder_name: "王小雨",
  first_captured_at: "2026-03-12T09:14:00Z",
  can_delete: true,
  older_messages_before: null,
  messages: [],
  processing: { state: "idle", count: 0, run_id: null, has_pending_draft: true },
  draft: {
    id: "draft-1",
    revision: 1,
    can_edit: true,
    ai_candidate_data: null,
    candidate_data: {
      ...Object.fromEntries(Object.keys(leadFields).map((key) => [key, null])),
      contact_name: "Marco",
      company: "Casa Brisa",
      follow_up_date: "2026-03-20",
    },
  },
};
const answers: Record<string, unknown> = {
  "GET /me/pending": {
    review: [
      {
        id: "record-1",
        content: "原来的文字",
        original_content: "原来的文字",
        capture_kind: "voice",
        captured_at: "2026-03-12T08:58:00Z",
        created_by: "user-1",
        created_by_name: "王小雨",
        is_mine: true,
        resolution: "needs_selection",
      },
    ],
    exhibition_timezone: FAIR.timezone,
  },
  "GET /leads/lead-1": LEAD,
  "GET /exhibitions/fair-1": FAIR,
  "GET /team": {
    id: "team-1",
    name: "展位团队",
    company_name: "Nordwind",
    company_background: "",
    product_glossary: "",
    can_edit: true,
  },
  "GET /profile": { sender_name: "Amy", email_signature: "" },
};

type Case = {
  page: string;
  open: () => ReactNode;
  field: string;
  submit: string;
  body: string;
  /** “去登录”先开的离开面板：标题、正文、留下、离开。没有就直接去登录页。 */
  sheet?: [string, string, string, string];
  back?: string;
};
const AGAIN = "你的修改还在这一页，可以先复制。登录后要重新修改。";
const CASES: Case[] = [
  {
    page: "核对文字",
    open: () => <ReviewScreen messageId="record-1" fromNotes={false} />,
    field: "记录文字",
    submit: "文字没问题，开始整理",
    body: "改过的文字还在这一页，可以先复制。",
    sheet: ["改过的文字还没提交", "现在离开，改过的文字不会保存。", "留在这里", "仍然离开"],
    back: "返回待处理",
  },
  {
    page: "核对客户资料",
    open: () => <LeadDetail leadId="lead-1" />,
    field: "联系人",
    submit: "确认客户资料",
    body: "你的修改还在这一页，可以先复制。",
    sheet: ["改了 1 处，还没保存", "离开后这 1 处修改会丢掉。", "留在这里", "不保存，离开"],
    back: "返回客户列表",
  },
  {
    page: "新建展会",
    open: () => <NewExhibition />,
    field: "展会名称",
    submit: "创建展会",
    body: "填的内容还在，可以先复制。登录后要重新填写。",
    back: "返回我的展会",
  },
  {
    page: "展会设置",
    open: () => <EditExhibition exhibitionId="fair-1" />,
    field: "展会名称",
    submit: "保存设置",
    body: AGAIN,
    back: "返回我的展会",
  },
  {
    page: "公司背景与术语",
    open: () => <CompanyPage />,
    field: "公司英文名",
    submit: "保存",
    body: AGAIN,
    back: "返回我的",
  },
  {
    page: "发件人资料",
    open: () => <SenderPage />,
    field: "英文姓名",
    submit: "保存",
    body: AGAIN,
    back: "返回我的",
  },
  {
    page: "上手引导第 1 步",
    open: () => <Onboarding onLeave={() => undefined} />,
    field: "展会名称",
    submit: "下一步：试录 10 秒",
    body: "填的内容还在，可以先复制。登录后要重新填写。",
  },
];

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
  window.scrollTo = () => undefined;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});
beforeEach(() => {
  shell.state = ready;
  vi.clearAllMocks();
  api.mockImplementation(async (path, init) => {
    const found = answers[`${init?.method ?? "GET"} ${path.split("?")[0]}`];
    if (!found) throw new ApiError("服务器的原因", 422);
    return structuredClone(found);
  });
});
afterEach(cleanup);

const TITLE = "登录已过期，请重新登录";
const button = (name: string) => screen.queryByRole<HTMLButtonElement>("button", { name });
/** 点击的时刻：`performance.now()` 之后 `after` 毫秒（出现后 500 毫秒内的点击不算）。 */
function clickAfter(target: HTMLElement, after: number) {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "timeStamp", { value: performance.now() + after });
  fireEvent(target, event);
}

describe.each(CASES)("$page", ({ page, open, field, submit, body, sheet, back }) => {
  async function edited() {
    if (page === "上手引导第 1 步") shell.state = { ...ready, exhibitions: [], current: null };
    render(open());
    const box = await screen.findByLabelText<HTMLInputElement>(field);
    fireEvent.input(box, { target: { value: "改过的内容" } });
    box.focus();
    return box;
  }

  it("内容留着、只读、能选中；只有一条横幅和“去登录”，焦点不动", async () => {
    const box = await edited();
    expect(box.readOnly).toBe(false);
    await refuse();
    expect(screen.getByLabelText(field)).toBe(box); // 没有重新挂载
    expect(box.value).toBe("改过的内容");
    expect(box.readOnly).toBe(true);
    expect(box.matches(":disabled")).toBe(false);
    expect(box.closest("[inert]")).toBeNull();
    expect(document.activeElement).toBe(box);

    const bar = button("去登录")!.closest("section")!;
    expect(within(bar).getAllByRole("button")).toHaveLength(1);
    expect(screen.getAllByText(TITLE)).toHaveLength(1);
    expect(within(bar).getByText(TITLE).closest("[data-tone]")?.getAttribute("data-tone")).toBe(
      "warn",
    );
    expect(within(bar).getByText(body)).toBeTruthy();
    expect(button(submit)).toBeNull();
  });

  it("提交失败的红色横幅换成这一条；焦点原来在提交按钮上就移到“去登录”", async () => {
    await edited();
    button(submit)!.focus();
    fireEvent.click(button(submit)!);
    await screen.findByText(/服务器的原因/);
    button(submit)!.focus();
    await refuse();
    expect(screen.queryByText(/服务器的原因/)).toBeNull();
    expect(document.querySelectorAll("[data-tone]:not([data-tone=review])")).toHaveLength(1);
    expect(document.activeElement).toBe(button("去登录"));
  });

  it("不能再提交：按回车、提交表单都不发请求", async () => {
    const box = await edited();
    await refuse();
    api.mockClear();
    if (box.form) fireEvent.submit(box.form);
    await act(async () => undefined);
    expect(api).not.toHaveBeenCalled();
  });

  const leave = sheet ? `先问“${sheet[0]}”` : "直接去登录页";
  it(`去登录：出现后 500 毫秒内的点击不算，之后${leave}`, async () => {
    await edited();
    await refuse();
    clickAfter(button("去登录")!, 200);
    expect(goLogin).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    clickAfter(button("去登录")!, 800);
    if (!sheet) return expect(goLogin).toHaveBeenCalledTimes(1);
    const [title, text, stay, go] = sheet;
    const dialog = screen.getByRole("dialog", { name: title });
    expect(within(dialog).getByText(text)).toBeTruthy();
    const names = within(dialog)
      .getAllByRole("button")
      .map((item) => item.textContent)
      .filter((name) => name && name !== "关闭");
    expect(names).toEqual([stay, go]);
    expect(goLogin).not.toHaveBeenCalled();
    clickAfter(within(dialog).getByRole("button", { name: go }), 1_500);
    expect(goLogin).toHaveBeenCalledTimes(1);
    expect(router.push).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it.runIf(back)("返回条和“去登录”一样", async () => {
    await edited();
    await refuse();
    const link = screen.getByRole("link", { name: back });
    expect(fireEvent.click(link)).toBe(false); // 不跳转
    if (sheet) expect(screen.getByRole("dialog", { name: sheet[0] })).toBeTruthy();
    else expect(goLogin).toHaveBeenCalledTimes(1);
  });

  it("停在“没能确认是否成功”时，先说登录后要看一下", async () => {
    await edited();
    api.mockRejectedValue(new ApiError("x", 503));
    fireEvent.click(button(submit)!);
    await screen.findAllByText(/没能确认是否|不确定客户资料/);
    await refuse();
    expect(screen.getByText(`刚才的提交没能确认，登录后先看一下。${body}`)).toBeTruthy();
    expect(document.querySelectorAll("[data-tone]:not([data-tone=review])")).toHaveLength(1);
    expect(screen.getByLabelText<HTMLInputElement>(field).closest("[inert]")).toBeNull();
    expect(screen.getByLabelText(field).matches(":disabled")).toBe(false);
  });
});

it("核对文字、没能确认时：离开面板用它原来的标题和正文", async () => {
  render(CASES[0].open());
  fireEvent.input(await screen.findByLabelText("记录文字"), { target: { value: "改过的内容" } });
  api.mockRejectedValue(new ApiError("x", 503));
  fireEvent.click(button(CASES[0].submit)!);
  await screen.findAllByText(/没能确认是否/);
  await refuse();
  clickAfter(button("去登录")!, 800);
  expect(screen.getByRole("dialog", { name: "没能确认是否提交成功" })).toBeTruthy();
});

it("核对文字的归属、核对客户资料的日期：被拒绝后改不了", async () => {
  const view = render(CASES[0].open());
  await screen.findByLabelText("记录文字");
  await refuse();
  expect(screen.getByLabelText("新客户").closest("[inert]")).not.toBeNull();
  view.unmount();
  shell.state = ready;
  render(CASES[1].open());
  await screen.findByLabelText("联系人");
  await refuse();
  expect(screen.getByLabelText<HTMLInputElement>("跟进日期").readOnly).toBe(true);
});

it.each([
  ["新建展会", 2],
  ["展会设置", 3],
] as const)("%s：有的手机在只读的日期框上仍能打开日历，选了也改不了", async (_name, index) => {
  render(CASES[index].open());
  fireEvent.input(await screen.findByLabelText("展会名称"), { target: { value: "改过的内容" } });
  const end = screen.getByLabelText<HTMLInputElement>("结束日期");
  fireEvent.input(end, { target: { value: "2026-03-14" } });
  await refuse();
  fireEvent.input(end, { target: { value: "2026-04-01" } });
  expect(end.value).toBe("2026-03-14");
  const start = screen.getByLabelText<HTMLInputElement>("开始日期");
  const before = start.value;
  fireEvent.input(start, { target: { value: "2026-04-01" } });
  expect(start.value).toBe(before);
});
