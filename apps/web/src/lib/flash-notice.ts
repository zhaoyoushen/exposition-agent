/**
 * 跨页面的一次性提示条（例如 /join 点“不加入”后回到首页显示 15-09）。
 *
 * 只放在内存里：应用内导航时模块变量还在，下一页取出后立即清掉；刷新后就没有了，
 * 提示条本来就是 4 秒的一次性信息，丢了不影响数据。不放进 sessionStorage，避免刷新后重复出现。
 */
let pending: string | null = null;

export function setFlashNotice(text: string): void {
  pending = text;
}

/** 取出并清掉；没有时返回 null。 */
export function takeFlashNotice(): string | null {
  const text = pending;
  pending = null;
  return text;
}
