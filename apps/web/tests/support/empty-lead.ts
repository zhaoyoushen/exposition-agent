import { expect, type APIRequestContext } from "@playwright/test";
import { randomUUID } from "node:crypto";

/**
 * 建一位还没有记录的客户，返回它的 ID，测试再用 URL 打开客户页（/leads/{id}）。
 *
 * EA-19 起客户列表没有“新建客户”按钮（PO 2026-12-23：新内容都从“记录”进来）。用户自己新建客户
 * 的路径是“记录”里打一段字再选“创建新客户”（leads-workflow.spec.ts 里有）；这几个流程测的是
 * 客户页上的保存原文和录音，所以直接经接口建一位空客户，不再从列表点按钮。
 *
 * 走前端同源的 /api/v1（和浏览器一样经 Next rewrite 到真实后端），用这个测试账号自己的令牌：
 * Supabase 密码登录取 access token → GET /me 取 membership_epoch → 当前用户唯一的展会 →
 * POST /exhibitions/{id}/leads（创建内容的写接口要带 X-Membership-Epoch）。
 */
export async function createEmptyLead(
  request: APIRequestContext,
  supabase: { API_URL: string; ANON_KEY?: string; PUBLISHABLE_KEY?: string },
  email: string,
  password: string,
): Promise<string> {
  const key = supabase.PUBLISHABLE_KEY ?? supabase.ANON_KEY ?? "";
  const login = await request.post(`${supabase.API_URL}/auth/v1/token?grant_type=password`, {
    headers: { apikey: key },
    data: { email, password },
  });
  expect(login.ok()).toBeTruthy();
  const auth = { Authorization: `Bearer ${(await login.json()).access_token}` };
  const me = await request.get("/api/v1/me", { headers: auth });
  expect(me.ok()).toBeTruthy();
  const epoch = (await me.json()).membership_epoch as string;
  const exhibitions = await request.get("/api/v1/exhibitions", { headers: auth });
  expect(exhibitions.ok()).toBeTruthy();
  const [exhibition] = (await exhibitions.json()).items as { id: string }[];
  const lead = await request.post(`/api/v1/exhibitions/${exhibition.id}/leads`, {
    headers: { ...auth, "X-Membership-Epoch": epoch },
    data: { client_lead_id: randomUUID() },
  });
  expect(lead.status()).toBe(201);
  return (await lead.json()).id as string;
}
