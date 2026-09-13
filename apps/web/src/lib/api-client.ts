/** HTTP 客户端：负责传输、超时和错误，业务页面不直接处理供应商响应。 */
import { getSupabase } from "./supabase";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function apiRequest(
  path: string,
  init: RequestInit = {},
  options: { timeoutMs?: number; blob?: boolean } = {},
): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);
  try {
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    if (path !== "/health") {
      const { data, error } = await getSupabase().auth.getSession();
      if (error || !data.session) throw new ApiError("请先登录。", 401);
      headers.set("Authorization", `Bearer ${data.session.access_token}`);
    }
    if (init.body && !headers.has("Content-Type") && !(init.body instanceof Blob))
      headers.set("Content-Type", "application/json");
    // 自动刷新由 Supabase SDK 管理，业务客户端不自动重试有副作用的请求。
    const response = await fetch(`/api/v1${path}`, {
      ...init,
      cache: "no-store",
      signal: controller.signal,
      headers,
    });
    if (response.ok && options.blob) return await response.blob();
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 401) window.dispatchEvent(new Event("auth-expired"));
      const error = isRecord(body) && isRecord(body.error) ? body.error : null;
      const message =
        typeof error?.message === "string"
          ? error.message
          : "暂时无法连接后端，请确认 Python 服务已启动后重试。";
      throw new ApiError(
        message,
        response.status,
        response.headers.get("X-Request-ID") ?? undefined,
      );
    }
    return body;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (controller.signal.aborted) {
      throw new ApiError("连接超时，请检查后端状态后重试。", 0);
    }
    throw new ApiError("暂时无法连接后端，请确认 Python 服务已启动后重试。", 0);
  } finally {
    clearTimeout(timeout);
  }
}

export type HealthResponse = {
  status: "ok";
  service: string;
  version: string;
  timestamp: string;
  request_id: string;
};

export async function getHealth(): Promise<HealthResponse> {
  const body = await apiRequest("/health");
  // TS 类型不会在运行时验证 JSON。M0 显式验证响应，避免把代理页面误当成功。
  if (
    !isRecord(body) ||
    body.status !== "ok" ||
    typeof body.service !== "string" ||
    typeof body.version !== "string" ||
    typeof body.timestamp !== "string" ||
    typeof body.request_id !== "string"
  ) {
    throw new ApiError("后端响应格式不符合约定，请检查接口版本。", 200);
  }
  return body as HealthResponse;
}
