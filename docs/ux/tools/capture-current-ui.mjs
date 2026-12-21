// EA-UX-01 现状截图脚本：只用于设计评审，不是产品测试。
// 前端以假 Supabase 地址启动，所有 /api/v1 与 Auth 请求由 Playwright 拦截并返回虚构数据，
// 不连接真实数据库或任何付费模型。用法（apps/web 已 npm ci，dev 服务在 3311 端口）：
//   node docs/ux/tools/capture-current-ui.mjs
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../../../apps/web/package.json"));
const { chromium } = require("@playwright/test");

const BASE = process.env.UX_BASE ?? "http://127.0.0.1:3311";
const OUT = path.join(here, "../screenshots");
const E1 = "11111111-1111-4111-8111-111111111111";
const L1 = "22222222-2222-4222-8222-222222222222"; // 有草稿
const L2 = "33333333-3333-4333-8333-333333333333"; // 已确认
const L3 = "44444444-4444-4444-8444-444444444444"; // 整理失败
const now = "2027-03-12T10:24:00Z";

const fields = (o = {}) => ({
  company: null, contact_name: null, country: null, city: null, contact_details: null,
  business_type: null, product: null, requirements: null, quantity: null, moq: null,
  target_price: null, delivery_requirement: null, next_action: null, owner_name: null,
  follow_up_date: null, follow_up_date_raw: null, notes: null, ...o,
});
const draftFields = fields({
  company: "Nordlicht Haushalt GmbH（虚构）", contact_name: "Lena Vogt", country: "Germany",
  city: "Hamburg", contact_details: "lena.vogt@example.com", business_type: "进口批发商",
  product: "硅胶折叠收纳盒", requirements: "需要 3 种颜色，外箱印客户 logo", quantity: "每色 2000 个",
  target_price: "EUR 1.80/个", delivery_requirement: "6 月底前到汉堡港", next_action: "下周二前发报价和样品照片",
  follow_up_date: "2027-03-16", follow_up_date_raw: "下周二",
});
const msg = (id, seq, content) => ({ id, client_message_id: id, content, recorded_at: now, sequence: seq });
const leads = {
  [L1]: { id: L1, exhibition_id: E1, exhibition_name: "2027 法兰克福春季家居展（虚构）", conversation_id: "c-l1", version: 1,
    confirmed_data: null, has_draft: true, draft: { id: "d1", revision: 1, base_version: 1, candidate_data: draftFields },
    messages: [msg("m1", 1, "德国汉堡的 Nordlicht 公司，Lena，做进口批发。要硅胶折叠收纳盒三种颜色，每色两千，目标价 1.8 欧，6 月底前到汉堡港，外箱印他们 logo。下周二前发报价和样品照片。")],
    older_messages_before: null, runs: [{ id: "r1", status: "succeeded", error_code: null, started_at: now }] },
  [L2]: { id: L2, exhibition_id: E1, exhibition_name: "2027 法兰克福春季家居展（虚构）", conversation_id: "c-l2", version: 2,
    confirmed_data: fields({ company: "Casa Brisa S.L.（虚构）", contact_name: "Marco Ruiz", country: "Spain", city: "Valencia", product: "竹制砧板", quantity: "1 个货柜", next_action: "发目录" }),
    has_draft: false, draft: null, messages: [msg("m2", 1, "西班牙瓦伦西亚 Casa Brisa，Marco，竹制砧板，一个货柜，先发目录。")],
    older_messages_before: null, runs: [{ id: "r2", status: "succeeded", error_code: null, started_at: now }] },
  [L3]: { id: L3, exhibition_id: E1, exhibition_name: "2027 法兰克福春季家居展（虚构）", conversation_id: "c-l3", version: 1,
    confirmed_data: null, has_draft: false, draft: null, messages: [msg("m3", 1, "法国里昂的买家，要不锈钢保温杯样品 5 个，名片稍后补。")],
    older_messages_before: null, runs: [{ id: "r3", status: "failed", error_code: "MODEL_TIMEOUT", started_at: now }] },
};
const exhibition = { id: E1, name: "2027 法兰克福春季家居展（虚构）", timezone: "Europe/Berlin", start_date: "2027-03-12", end_date: "2027-03-15", default_owner_name: "王小雨" };
const exhibitions = [exhibition, { id: "55555555-5555-4555-8555-555555555555", name: "2026 广交会秋季（虚构）", timezone: "Asia/Shanghai", start_date: "2026-10-15", end_date: null, default_owner_name: null }];
const profile = { company_background: "", product_glossary: "", last_exhibition_id: E1 };
const conversation = { id: "c-pub", messages: [
  { id: "p1", sequence: 1, content: "刚才那位意大利客户把数量改成了 800 个，先记下来。", recorded_at: now, resolution: "needs_selection", routed_lead_id: null },
  { id: "p2", sequence: 2, content: "隔壁展位在推同款收纳盒，价格比我们低约 10%。", recorded_at: now, resolution: "note", routed_lead_id: null },
  { id: "p3", sequence: 3, content: "Lena 说样品可以寄到她们汉堡仓库。", recorded_at: now, resolution: "customer", routed_lead_id: L1 },
] };

function b64url(o) { return Buffer.from(JSON.stringify(o)).toString("base64url"); }
const exp = Math.floor(Date.now() / 1000) + 3600 * 24;
const user = { id: "99999999-9999-4999-8999-999999999999", aud: "authenticated", role: "authenticated", email: "demo.booth@example.com", app_metadata: {}, user_metadata: {}, created_at: now };
const session = { access_token: `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({ sub: user.id, exp, role: "authenticated", email: user.email })}.sig`,
  refresh_token: "fake-refresh", token_type: "bearer", expires_in: 86400, expires_at: exp, user };

async function mockApi(page) {
  await page.route("http://127.0.0.1:59999/**", (r) => r.fulfill({ json: r.request().url().includes("/user") ? user : session }));
  await page.route("**/api/v1/**", (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname.replace("/api/v1", "");
    const m = route.request().method();
    if (p === "/profile") return route.fulfill({ json: profile });
    if (p === "/exhibitions") return route.fulfill({ json: { items: exhibitions, next_offset: null } });
    if (p === `/exhibitions/${E1}`) return route.fulfill({ json: exhibition });
    if (p === `/exhibitions/${E1}/leads`) return route.fulfill({ json: { items: Object.values(leads), next_offset: null } });
    if (p === `/exhibitions/${E1}/conversation`) return route.fulfill({ json: conversation });
    const lm = p.match(/^\/leads\/([0-9a-f-]+)$/);
    if (lm && m === "GET") return route.fulfill({ json: leads[lm[1]] });
    return route.fulfill({ status: 404, json: { error: { message: "mock: not found" } } });
  });
}

const shots = [
  { name: "01-home", url: "/", auth: false },
  { name: "02-login", url: "/login", auth: false },
  { name: "03-register", url: "/register", auth: false },
  { name: "04-exhibition-list", url: "/exhibitions" },
  { name: "05-exhibition-leads", url: `/exhibitions/${E1}` },
  { name: "06-exhibition-notes", url: `/exhibitions/${E1}/notes` },
  { name: "07-lead-draft-review", url: `/leads/${L1}` },
  { name: "08-lead-confirmed", url: `/leads/${L2}` },
  { name: "09-lead-run-failed", url: `/leads/${L3}` },
  { name: "10-audio-recording", url: `/leads/${L2}`, action: async (page) => {
      await page.getByRole("button", { name: "开始录音" }).click();
      await page.getByRole("button", { name: "停止录音" }).waitFor();
      await page.waitForTimeout(3200);
      await page.getByRole("region", { name: "录音" }).evaluate((el) => el.scrollIntoView({ block: "start" }));
    }, viewportOnly: true },
  { name: "11-backend-offline", url: `/exhibitions/${E1}`, offline: true, viewportOnly: true },
];

const browser = await chromium.launch({ channel: "msedge", args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
for (const s of shots) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "zh-CN", timezoneId: "Europe/Berlin" });
  if (s.auth !== false)
    await context.addInitScript((v) => localStorage.setItem("sb-127-auth-token", v), JSON.stringify(session));
  const page = await context.newPage();
  if (s.offline) {
    await page.route("http://127.0.0.1:59999/**", (r) => r.fulfill({ json: session }));
    await page.route("**/api/v1/**", (r) => r.fulfill({ status: 502, body: "Bad Gateway" }));
  } else await mockApi(page);
  await page.goto(BASE + s.url, { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  if (s.action) await s.action(page);
  await page.screenshot({ path: path.join(OUT, `${s.name}.png`) });
  if (!s.viewportOnly) await page.screenshot({ path: path.join(OUT, `${s.name}-full.png`), fullPage: true });
  console.log("captured", s.name);
  await context.close();
}
await browser.close();
