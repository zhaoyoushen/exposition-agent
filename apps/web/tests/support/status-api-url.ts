/**
 * 补出 `supabase status` 里的 API_URL。
 *
 * Data API 关闭时（supabase/config.toml 的 [api] enabled = false，EA-SEC-03）CLI 2.117.0 不输出
 * API_URL，但网关仍在同一地址提供 /auth/v1；从同一网关的 STORAGE_S3_URL 取出地址。
 * 与 scripts/local_stack.py 的 supabase_status 相同。
 */
export function withApiUrl<T extends { API_URL?: string; STORAGE_S3_URL?: string }>(
  status: T,
): T & { API_URL: string } {
  if (status.API_URL) return { ...status, API_URL: status.API_URL };
  if (!status.STORAGE_S3_URL)
    throw new Error("supabase status has neither API_URL nor STORAGE_S3_URL");
  return { ...status, API_URL: new URL(status.STORAGE_S3_URL).origin };
}
