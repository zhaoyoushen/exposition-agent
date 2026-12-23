import type { Page } from "@playwright/test";

/**
 * 焦点环时间序列取样（QA EA-QA-09A 编写；tests/team-invites-ui.spec.ts 使用）。
 *
 * 只读最终样式会漏掉“聚焦瞬间从白色过渡到蓝色”的问题，所以在页面里装一个 focusin 监听：
 * - 聚焦事件里同步读一次 getComputedStyle（同一帧，浏览器还没画出这一帧）；
 * - 之后两个 requestAnimationFrame 各读一次；
 * - 再每隔 25ms 读一次，直到 400ms（按钮的 transition-colors 是 150ms）。
 * 每次都按 WCAG 相对亮度算焦点环颜色与“焦点环所在位置的背景”的对比度：
 * outline-offset ≥ 0 时焦点环画在元素外面，背景取最近的不透明祖先；offset < 0 时画在元素里面，
 * 背景先取元素自己的不透明背景。outline-style 为 none 的取样不计入（还没显示焦点环）。
 */
export type FocusSample = {
  t: number;
  at: string;
  color: string;
  style: string;
  width: string;
  offset: string;
  bg: string;
  ratio: number;
  fv: boolean;
};
export type FocusRecord = {
  seq: number;
  text: string;
  tag: string;
  role: string | null;
  cls: string;
  disabled: boolean;
  busy: string | null;
  samples: FocusSample[];
};

export async function installFocusSampler(page: Page) {
  await page.addInitScript(() => {
    type W = Window & { __focus?: unknown[]; __focusSeq?: number };
    const w = window as W;
    w.__focus = [];
    w.__focusSeq = 0;
    const parse = (c: string) => (c.match(/[\d.]+/g) ?? []).slice(0, 4).map(Number);
    const lum = (rgb: number[]) => {
      const [r, g, b] = rgb.slice(0, 3).map((v) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const opaque = (c: string) => {
      if (!c || c === "transparent") return false;
      const p = parse(c);
      return p.length < 4 || p[3] > 0.5;
    };
    const bgFor = (el: Element, inside: boolean) => {
      let n: Element | null = inside ? el : el.parentElement;
      while (n) {
        const c = getComputedStyle(n).backgroundColor;
        if (opaque(c)) return c;
        n = n.parentElement;
      }
      return "rgb(255, 255, 255)";
    };
    document.addEventListener(
      "focusin",
      (e) => {
        const el = e.target as HTMLElement;
        const t0 = performance.now();
        const rec = {
          seq: (w.__focusSeq = (w.__focusSeq ?? 0) + 1),
          text: (el.innerText || el.getAttribute("aria-label") || "")
            .trim()
            .replace(/\s+/g, " ")
            .slice(0, 30),
          tag: el.tagName,
          role: el.getAttribute("role"),
          cls: (el.getAttribute("class") ?? "").slice(0, 400),
          disabled: (el as HTMLButtonElement).disabled === true,
          busy: el.getAttribute("aria-busy"),
          samples: [] as unknown[],
        };
        const take = (at: string) => {
          const cs = getComputedStyle(el);
          const inside = parseFloat(cs.outlineOffset) < 0;
          const bg = bgFor(el, inside);
          const L1 = lum(parse(cs.outlineColor));
          const L2 = lum(parse(bg));
          rec.samples.push({
            t: Math.round(performance.now() - t0),
            at,
            color: cs.outlineColor,
            style: cs.outlineStyle,
            width: cs.outlineWidth,
            offset: cs.outlineOffset,
            bg,
            ratio: Math.round(((Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05)) * 100) / 100,
            fv: el.matches(":focus-visible"),
          });
        };
        take("sync");
        requestAnimationFrame(() => {
          take("raf1");
          requestAnimationFrame(() => take("raf2"));
        });
        for (let ms = 25; ms <= 400; ms += 25) setTimeout(() => take(`+${ms}ms`), ms);
        w.__focus!.push(rec);
      },
      true,
    );
  });
}

export async function takeFocusRecords(page: Page): Promise<FocusRecord[]> {
  await page.waitForTimeout(450);
  return page.evaluate(() => {
    const w = window as Window & { __focus?: unknown[] };
    const out = w.__focus ?? [];
    w.__focus = [];
    return out as FocusRecord[];
  });
}

/** 有焦点环（style ≠ none 且宽度 > 0）的取样里最低的对比度；没有焦点环时返回 null。 */
export function minRatio(rec: FocusRecord): number | null {
  const shown = rec.samples.filter((s) => s.style !== "none" && parseFloat(s.width) > 0);
  if (!shown.length) return null;
  return Math.min(...shown.map((s) => s.ratio));
}

/** 按 Tab 走一遍，直到焦点回到已见过的元素或到达上限；返回每个元素的取样记录。 */
export async function tabWalk(page: Page, max = 30, key = "Tab"): Promise<FocusRecord[]> {
  const all: FocusRecord[] = [];
  const seen = new Set<string>();
  await takeFocusRecords(page); // 清掉之前的
  for (let i = 0; i < max; i++) {
    await page.keyboard.press(key);
    const recs = await takeFocusRecords(page);
    const id = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return "";
      const path: string[] = [];
      let n: Element | null = el;
      while (n && n !== document.body) {
        path.push(n.tagName + ":" + [...(n.parentElement?.children ?? [])].indexOf(n));
        n = n.parentElement;
      }
      return path.join("/");
    });
    if (seen.has(id)) break;
    seen.add(id);
    all.push(...recs);
  }
  return all;
}
