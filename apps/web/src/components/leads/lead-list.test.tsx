import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import type { Lead } from "@/lib/lead-fields";
import {
  clearDeletedLeads,
  markLeadDeleted,
  rememberList,
  type LeadListPage,
} from "@/lib/lead-list";
import { LeadCard } from "./lead-card";
import { LeadList } from "./lead-list";

/* EA-19：客户卡片、筛选、搜索、导出、删除后不闪空（states.md §4“客户列表”、§5，样稿 05、22）。 */

const api = vi.hoisted(() => ({ handler: (() => null) as (path: string) => unknown }));
vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  apiRequest: vi.fn(async (path: string) => {
    const value = api.handler(path);
    if (value instanceof Error) throw value;
    return value instanceof Promise ? await value : value;
  }),
}));

const FAIR = "fair-1";
const TZ = "Europe/Berlin";

function lead(id: string, extra: Partial<Lead> = {}): Lead {
  return {
    id,
    exhibition_id: FAIR,
    exhibition_name: "虚构展会",
    conversation_id: `c-${id}`,
    version: 0,
    confirmed_data: null,
    draft: null,
    messages: [],
    older_messages_before: null,
    processing: {} as Lead["processing"],
    recorder_name: "王小雨",
    first_captured_at: "2027-03-12T09:14:00Z",
    first_captured_at_corrected: false,
    processing_state: "idle",
    confirmation_state: "pending",
    can_confirm: true,
    display: {
      company: "Nordlicht Haushalt",
      contact_name: "Lena Vogt",
      country: "Germany",
      product: "硅胶收纳盒",
    },
    ...extra,
  };
}

function listPage(items: Lead[], extra: Partial<LeadListPage> = {}): LeadListPage {
  return {
    items,
    next_offset: null,
    exhibition_timezone: TZ,
    counts: { pending: 5 },
    filter: "all",
    q: null,
    ...extra,
  };
}

const network = () => new ApiError("x", 0, undefined, "NETWORK");
let calls: string[] = [];

function serve(routes: (path: string) => unknown) {
  calls = [];
  api.handler = (path) => {
    calls.push(path);
    if (path.endsWith("/export/summary")) {
      const value = routes(path);
      return value ?? { exportable: 18, unconfirmed: 5 };
    }
    return routes(path);
  };
}

function renderList(isAdmin = false, listKey = `user:${FAIR}:${Math.random()}`) {
  return render(<LeadList exhibitionId={FAIR} listKey={listKey} isAdmin={isAdmin} />);
}

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  });
});

beforeEach(() => {
  clearDeletedLeads();
  URL.createObjectURL = vi.fn(() => "blob:x");
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("LeadCard", () => {
  const renderCard = (extra: Partial<Lead>) =>
    render(<LeadCard lead={lead("a", extra)} timezone={TZ} />);

  it("三行：联系人接公司名 + 状态标签；国家 · 产品；录入人 · 时间；整张卡片是链接", () => {
    renderCard({});
    const card = screen.getByRole("link");
    expect(card.getAttribute("href")).toBe("/leads/a");
    expect(card.textContent).toContain("Lena Vogt Nordlicht Haushalt");
    expect(within(card).getByText("待确认")).toBeTruthy();
    expect(card.textContent).toContain("Germany · 硅胶收纳盒");
    expect(card.textContent).toContain("录入人 王小雨");
    expect(card.textContent).toContain("03-12 10:14");
    expect(within(card).queryByText("删除")).toBeNull();
  });

  it("只有公司名时公司名加粗；都没有时写“未命名客户”、不带时间；没有国家和产品不占行", () => {
    renderCard({
      display: { company: "Casa Brisa", contact_name: null, country: null, product: null },
      confirmation_state: "confirmed",
    });
    expect(screen.getByText("Casa Brisa").tagName).toBe("B");
    expect(screen.getByText("已确认")).toBeTruthy();
    cleanup();
    renderCard({
      display: { company: null, contact_name: null, country: null, product: null },
      confirmation_state: "none",
    });
    const title = screen.getByText("未命名客户");
    expect(title.textContent).toBe("未命名客户");
    expect(screen.queryByText("待确认")).toBeNull();
    expect(screen.getByRole("link").textContent).not.toContain("·  ·");
  });

  it("第三行只放一个标签：整理中时不显示“时间已校正”；没有状态时显示", () => {
    renderCard({ processing_state: "processing", first_captured_at_corrected: true });
    expect(screen.getByText("整理中")).toBeTruthy();
    expect(screen.queryByText("时间已校正")).toBeNull();
    cleanup();
    renderCard({ processing_state: "failed" });
    expect(screen.getByText("整理失败")).toBeTruthy();
    expect(screen.queryByText("重新整理")).toBeNull();
    cleanup();
    renderCard({ first_captured_at_corrected: true });
    expect(screen.getByText("时间已校正")).toBeTruthy();
  });
});

describe("LeadList 筛选和搜索", () => {
  it("只有“待确认”带数量，数量为 0 时不带数字", async () => {
    serve(() => listPage([lead("a")]));
    renderList();
    expect(await screen.findByRole("button", { name: "待确认 5" })).toBeTruthy();
    cleanup();
    serve(() => listPage([lead("a")], { counts: { pending: 0 } }));
    renderList();
    expect(await screen.findByRole("button", { name: "待确认" })).toBeTruthy();
  });

  it("切换筛选：按钮立刻选中，旧列表留着并显示细进度条，结果回来一次替换", async () => {
    let release: (value: LeadListPage) => void = () => undefined;
    serve((path) =>
      path.includes("filter=pending")
        ? new Promise<LeadListPage>((resolve) => (release = resolve))
        : listPage([
            lead("a"),
            lead("b", {
              display: {
                company: "Casa Brisa",
                contact_name: "Marco Ruiz",
                country: null,
                product: null,
              },
            }),
          ]),
    );
    renderList();
    await screen.findByText("Marco Ruiz");
    await userEvent.click(screen.getByRole("button", { name: "待确认 5" }));
    expect(screen.getByRole("button", { name: "待确认 5" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByText("Marco Ruiz")).toBeTruthy();
    expect(screen.getByTestId("filter-progress")).toBeTruthy();
    await act(async () =>
      release(listPage([lead("a")], { filter: "pending", counts: { pending: 1 } })),
    );
    expect(screen.queryByText("Marco Ruiz")).toBeNull();
    expect(screen.queryByTestId("filter-progress")).toBeNull();
    expect(calls).toContain(`/exhibitions/${FAIR}/leads?filter=pending`);
  });

  it("“待确认”为空：成员和管理员的说明不同", async () => {
    serve((path) =>
      path.includes("filter=pending")
        ? listPage([], { filter: "pending", counts: { pending: 0 } })
        : listPage([lead("a")]),
    );
    renderList(false);
    await userEvent.click(await screen.findByRole("button", { name: "待确认 5" }));
    expect(await screen.findByText("没有等你确认的客户")).toBeTruthy();
    expect(screen.getByText("其余的要由录入的同事或管理员确认。")).toBeTruthy();
    cleanup();
    renderList(true);
    await userEvent.click(await screen.findByRole("button", { name: "待确认 5" }));
    expect(await screen.findByText("没有待确认的客户")).toBeTruthy();
  });

  it("本展会没有客户：不显示搜索、筛选和导出，引导去记录；没有“新建客户”", async () => {
    serve(() => listPage([], { counts: { pending: 0 } }));
    renderList();
    expect(await screen.findByText("这个展会还没有客户")).toBeTruthy();
    expect(screen.getByRole("link", { name: "去记录" }).getAttribute("href")).toBe("/record");
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("group", { name: "筛选" })).toBeNull();
    expect(screen.queryByText("新建客户")).toBeNull();
  });

  it("搜索防抖后带 q 请求；无结果时复述关键词和筛选；超长时提示、不请求", async () => {
    serve((path) =>
      path.includes("q=") ? listPage([], { q: "Nordwnd", filter: "all" }) : listPage([lead("a")]),
    );
    renderList();
    const box = await screen.findByRole("searchbox", { name: "搜索客户" });
    await userEvent.type(box, " Nordwnd ");
    expect(await screen.findByText("没有找到 “Nordwnd”")).toBeTruthy();
    expect(calls).toContain(`/exhibitions/${FAIR}/leads?q=Nordwnd`);
    const before = calls.length;
    await userEvent.clear(box);
    await userEvent.click(box);
    await userEvent.paste("棉".repeat(101));
    expect(screen.getByText("搜索词最多 100 个字，现在超出 1 个字。")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(calls.slice(before).some((path) => path.includes("q=%E6%A3%89"))).toBe(false);
  });

  it("首次读取失败：出错块和“重新读取”，不同时显示正在读取", async () => {
    serve((path) => (path.endsWith("/leads") ? network() : null));
    renderList();
    expect(await screen.findByText("读取不到客户列表")).toBeTruthy();
    expect(screen.getByText("连接不上，请检查网络后再试一次。")).toBeTruthy();
    expect(screen.queryByText("正在读取…")).toBeNull();
  });
});

describe("LeadList 导出", () => {
  function exportResponse(rows: number, skipped: number) {
    return {
      blob: new Blob(["x"]),
      headers: new Headers({
        "X-Export-Rows": String(rows),
        "X-Export-Skipped-Rows": String(skipped),
      }),
    };
  }

  it("还有没确认过的客户：面板写全队的 N，按钮“导出 M 位”和“先去确认”；成功提示用 X-Export-Rows", async () => {
    serve((path) =>
      path.endsWith("export.xlsx")
        ? exportResponse(17, 0)
        : path.endsWith("/export/summary")
          ? null
          : listPage([lead("a")]),
    );
    renderList();
    await userEvent.click(await screen.findByRole("button", { name: "导出" }));
    await screen.findByText("导出只含已确认的 18 位，还有 5 位没有确认过。");
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("导出只含已确认的 18 位，还有 5 位没有确认过。");
    expect(within(dialog).getByRole("button", { name: "先去确认" })).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "导出 18 位" }));
    expect(await screen.findByText("已导出 17 位")).toBeTruthy();
  });

  it("有被跳过的行：提示条不自动消失，右侧“知道了”", async () => {
    serve((path) =>
      path.endsWith("/export/summary")
        ? { exportable: 18, unconfirmed: 0 }
        : path.endsWith("export.xlsx")
          ? exportResponse(16, 2)
          : listPage([lead("a")]),
    );
    renderList();
    await userEvent.click(await screen.findByRole("button", { name: "导出" }));
    expect(
      await screen.findByText(
        "已导出 16 位。另有 2 位客户的资料有问题，没有导出，请截图告诉团队管理员。",
      ),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "知道了" }));
    expect(screen.queryByText(/已导出 16 位/)).toBeNull();
  });

  it("导出失败：红色提示条带原因和“重试”；没有已确认客户时导出行变灰并写原因", async () => {
    serve((path) =>
      path.endsWith("export.xlsx")
        ? network()
        : path.endsWith("/export/summary")
          ? { exportable: 3, unconfirmed: 0 }
          : listPage([lead("a")]),
    );
    renderList();
    await userEvent.click(await screen.findByRole("button", { name: "导出" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("导出没成功。连接不上，请检查网络后再试一次。");
    expect(within(alert).getByRole("button", { name: "重试" })).toBeTruthy();
    cleanup();
    serve((path) =>
      path.endsWith("/export/summary") ? { exportable: 0, unconfirmed: 2 } : listPage([lead("a")]),
    );
    renderList();
    expect(await screen.findByText("还没有已确认的客户")).toBeTruthy();
    expect((screen.getByRole("button", { name: "导出" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("LeadList 删除后不闪空（EA-14 第 5 条）", () => {
  it("先显示离开时的列表（去掉删除的那位）；重新读取失败时保留并显示横幅，再失败加原因", async () => {
    const key = "user:fair-1:deleted";
    rememberList(key, {
      filter: "all",
      query: "",
      page: listPage([
        lead("a"),
        lead("b", {
          display: {
            company: "Casa Brisa",
            contact_name: "Marco Ruiz",
            country: null,
            product: null,
          },
        }),
      ]),
      pendingCount: 5,
    });
    markLeadDeleted("a", "已删除 Lena Vogt · Nordlicht Haushalt");
    serve((path) => (path.includes("/leads") ? network() : null));
    renderList(false, key);
    expect(screen.getByText("Marco Ruiz")).toBeTruthy();
    // 删除提示用浮动提示条（不占文档流）。
    expect(screen.getByRole("status", { name: "" }).textContent).toContain(
      "已删除 Lena Vogt · Nordlicht Haushalt",
    );
    expect(screen.queryByText("Lena Vogt")).toBeNull();
    expect(screen.queryByText("这个展会还没有客户")).toBeNull();
    expect(await screen.findByText("客户列表可能不是最新的")).toBeTruthy();
    expect(screen.getByText("Marco Ruiz")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "重新读取" }));
    await waitFor(() => expect(screen.getByText("连接不上，请检查网络后再试一次。")).toBeTruthy());
    serve(() =>
      listPage([
        lead("c", {
          display: {
            company: "Hemma AB",
            contact_name: "Jonas Berg",
            country: null,
            product: null,
          },
        }),
      ]),
    );
    await userEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(await screen.findByText("Jonas Berg")).toBeTruthy();
    expect(screen.queryByText("客户列表可能不是最新的")).toBeNull();
  });
});

describe("LeadList 整理结束后的自动刷新", () => {
  it("轮询读到的行整行替换：名字、卡片字段、待确认标签和“待确认”数量都换成新的", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    serve((path) => {
      if (!path.includes("/leads")) return null;
      reads += 1;
      if (reads === 1)
        return listPage(
          [
            lead("a", {
              processing_state: "processing",
              confirmation_state: "none",
              display: { company: null, contact_name: null, country: null, product: null },
            }),
          ],
          { counts: { pending: 2 } },
        );
      return listPage([lead("a")], { counts: { pending: 3 } });
    });
    renderList();
    expect(await screen.findByText("未命名客户")).toBeTruthy();
    expect(screen.getByRole("button", { name: "待确认 2" })).toBeTruthy();
    expect(screen.getByText("整理中")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });
    expect(await screen.findByText("Lena Vogt")).toBeTruthy();
    expect(screen.queryByText("未命名客户")).toBeNull();
    expect(screen.queryByText("整理中")).toBeNull();
    const card = screen.getByRole("link");
    expect(within(card).getByText("待确认")).toBeTruthy();
    expect(card.textContent).toContain("Germany · 硅胶收纳盒");
    expect(screen.getByRole("button", { name: "待确认 3" })).toBeTruthy();
    expect(calls.some((path) => path.endsWith("/leads?limit=1"))).toBe(true);
  });

  const casa = (extra: Partial<Lead> = {}) =>
    lead("b", {
      confirmation_state: "confirmed",
      display: { company: "Casa Brisa", contact_name: "Marco Ruiz", country: null, product: null },
      ...extra,
    });

  async function settle() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });
  }

  /** 客户详情（GET /leads/{id}）：带同一套卡片字段，整理已结束。 */
  function detail(id: string, extra: Partial<Lead> = {}) {
    return lead(id, {
      draft: null,
      processing: { state: "idle" } as Lead["processing"],
      ...extra,
    });
  }

  it("“已确认”里正在整理的客户整理完变成待确认：读详情后卡片离开列表，不再轮询，待确认数量更新", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let polls = 0;
    serve((path) => {
      if (path === "/leads/a") return detail("a", { confirmation_state: "pending" });
      if (!path.includes("/leads")) return null;
      if (!path.includes("filter=confirmed"))
        return listPage([lead("x")], { counts: { pending: 2 } });
      if (!path.includes("limit="))
        return listPage(
          [casa(), lead("a", { confirmation_state: "confirmed", processing_state: "processing" })],
          { filter: "confirmed", counts: { pending: 2 } },
        );
      polls += 1;
      return listPage([casa()], { filter: "confirmed", counts: { pending: 3 } });
    });
    renderList();
    await userEvent.click(await screen.findByRole("button", { name: "已确认" }));
    expect(await screen.findByText("Lena Vogt")).toBeTruthy();
    expect(screen.getByText("整理中")).toBeTruthy();
    await settle();
    await waitFor(() => expect(screen.queryByText("Lena Vogt")).toBeNull());
    expect(calls).toContain("/leads/a");
    expect(screen.getByText("Marco Ruiz")).toBeTruthy();
    expect(screen.queryByText("整理中")).toBeNull();
    expect(screen.getByRole("button", { name: "待确认 3" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "已确认" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    const after = polls;
    await settle();
    await settle();
    expect(polls).toBe(after);
  });

  it("有搜索词、整理后的新名字不再匹配：卡片留着并显示新状态，不再轮询，待确认数量更新（不重新搜索）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let polls = 0;
    serve((path) => {
      if (path === "/leads/a")
        return detail("a", {
          display: { company: "Nordwind", contact_name: null, country: null, product: null },
        });
      if (!path.includes("/leads")) return null;
      if (!path.includes("q=")) return listPage([lead("x")], { counts: { pending: 2 } });
      const unnamed = lead("a", {
        processing_state: "processing",
        confirmation_state: "none",
        display: { company: "Casa Bri", contact_name: null, country: null, product: null },
      });
      if (!path.includes("limit="))
        return listPage([unnamed, casa()], { q: "Casa", counts: { pending: 2 } });
      polls += 1;
      return listPage([casa()], { q: "Casa", counts: { pending: 3 } });
    });
    renderList();
    await userEvent.type(await screen.findByRole("searchbox", { name: "搜索客户" }), "Casa");
    expect(await screen.findByText("Casa Bri")).toBeTruthy();
    const searches = calls.filter((path) => path.includes("q=Casa") && !path.includes("limit="));
    await settle();
    expect(await screen.findByText("Nordwind")).toBeTruthy();
    expect(screen.queryByText("Casa Bri")).toBeNull();
    expect(screen.queryByText("整理中")).toBeNull();
    expect(screen.getByText("Marco Ruiz")).toBeTruthy();
    expect(screen.getByRole("button", { name: "待确认 3" })).toBeTruthy();
    const after = polls;
    await settle();
    await settle();
    expect(polls).toBe(after);
    // 整理结束后不重新跑整个搜索。
    expect(calls.filter((path) => path.includes("q=Casa") && !path.includes("limit="))).toEqual(
      searches,
    );
  });

  it("“全部”里正在整理的客户被同事新建的客户挤出第一页：卡片留着并更新，不再轮询", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let polls = 0;
    serve((path) => {
      if (path === "/leads/a") return detail("a");
      if (!path.includes("/leads")) return null;
      if (!path.includes("limit="))
        return listPage(
          [
            lead("a", {
              processing_state: "processing",
              confirmation_state: "none",
              display: { company: null, contact_name: null, country: null, product: null },
            }),
            casa(),
          ],
          { counts: { pending: 2 } },
        );
      polls += 1;
      // 同事刚新建的客户排在最前，第一页（limit=2）里已经没有 a。
      return listPage(
        [
          lead("new", {
            confirmation_state: "none",
            display: {
              company: "Hemma AB",
              contact_name: "Jonas Berg",
              country: null,
              product: null,
            },
          }),
          casa(),
        ],
        { counts: { pending: 3 }, next_offset: 2 },
      );
    });
    renderList();
    expect(await screen.findByText("未命名客户")).toBeTruthy();
    await settle();
    expect(await screen.findByText("Lena Vogt")).toBeTruthy();
    expect(calls).toContain("/leads/a");
    const card = screen.getByText("Lena Vogt").closest("a")!;
    expect(within(card).getByText("待确认")).toBeTruthy();
    expect(screen.queryByText("整理中")).toBeNull();
    expect(screen.getAllByRole("link")).toHaveLength(2); // 不把同事新建的客户插进来，也不删 a
    expect(screen.getByRole("button", { name: "待确认 3" })).toBeTruthy();
    const after = polls;
    await settle();
    await settle();
    expect(polls).toBe(after);
  });

  it("没读到的整理中客户已被删除（详情 404）：卡片离开列表", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    serve((path) => {
      if (path === "/leads/a") return new ApiError("不存在", 404);
      if (!path.includes("/leads")) return null;
      if (!path.includes("limit="))
        return listPage([lead("a", { processing_state: "processing" }), casa()]);
      return listPage([casa()]);
    });
    renderList();
    expect(await screen.findByText("Lena Vogt")).toBeTruthy();
    await settle();
    await waitFor(() => expect(screen.queryByText("Lena Vogt")).toBeNull());
    expect(screen.getByText("Marco Ruiz")).toBeTruthy();
  });
});
