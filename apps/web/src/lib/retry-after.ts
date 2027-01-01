/** 只读整数秒；日期写法、小数、负数都当作没有（架构师 PR A 规则 3）。 */
export function retryAfterSeconds(response: Response): number | undefined {
  const value = response.headers.get("Retry-After")?.trim() ?? "";
  return /^\d+$/.test(value) ? Number(value) : undefined;
}
