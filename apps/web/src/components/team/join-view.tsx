"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { Button, buttonClassName } from "@/components/ui/button";
import { cx, focusRing } from "@/components/ui/cx";
import type { JoinResult } from "@/lib/team-api";

/**
 * /join 的各个状态（docs/ux/states.md 第 8 节，样稿 14-03、14-04、14-05）。
 *
 * 纯展示组件：状态由 JoinPage 决定，/dev/team 预览页用同一组件渲染每个状态给 Designer 验收。
 * 团队名只出现在登录之后的结果页里（接口只对已登录、持有有效链接的人返回团队名，ADR 0014 增补 B.2）；
 * 未登录状态（signed-out）不显示任何团队信息。
 */
export type JoinViewState =
  { kind: "signed-out" } | { kind: "joining" } | { kind: "no-token" } | JoinResult;

type Props = {
  state: JoinViewState;
  /** 粘贴新链接后加入；返回前保持按钮加载态。 */
  onPaste?: (text: string) => Promise<void> | void;
  onRetry?: () => void;
};

export function JoinView({ state, onPaste, onRetry }: Props) {
  switch (state.kind) {
    case "signed-out":
      return (
        <Shell icon="info" title="你收到了一个团队邀请">
          <p className="m-0">
            登录或注册后就能加入。请在这个标签页里完成：邀请链接只保存在当前标签页，换了浏览器或标签页，需要重新打开邀请链接。
          </p>
          <div className="grid gap-2">
            <Link href="/login?next=/join" className={buttonClassName({ size: "lg", block: true })}>
              登录后加入
            </Link>
            <Link
              href="/register?next=/join"
              className={buttonClassName({ variant: "secondary", block: true })}
            >
              还没有账号，先注册
            </Link>
          </div>
        </Shell>
      );
    case "joining":
      return (
        <Shell icon="info" title="正在加入团队…">
          <p className="m-0" role="status">
            请稍候，不要关闭这一页。
          </p>
        </Shell>
      );
    case "joined":
      return (
        <Shell icon="ok" title={`已加入“${state.teamName}”`}>
          <p className="m-0">你现在能看到团队的全部展会和客户。</p>
          <Link href="/record" className={buttonClassName({ size: "lg", block: true })}>
            开始记录
          </Link>
        </Shell>
      );
    case "has_customer_data":
      return (
        <Shell icon="warn" title={`还不能加入“${state.teamName}”`}>
          <p className="m-0">你现在的团队里还有客户资料或记录。一个账号只能在一个团队里。</p>
          <div className="rounded-lg bg-surface px-4 py-3.5">
            要加入新团队：先在原团队导出 Excel 留底，再删除这些客户和记录。
            <strong className="text-ink">只导出不会让你通过。</strong>
          </div>
          <BackToTeam />
        </Shell>
      );
    case "has_other_members":
      return (
        <Shell icon="warn" title={`还不能加入“${state.teamName}”`}>
          <p className="m-0">你所在的团队还有其他成员，需要原团队管理员先把你移除。</p>
          <BackToTeam />
        </Shell>
      );
    case "invalid":
    case "no-token":
      return (
        <Shell
          icon="alert"
          title={state.kind === "invalid" ? "这个邀请链接用不了" : "没有找到邀请链接"}
        >
          <p className="m-0">
            {state.kind === "invalid"
              ? "它可能已经过期，或者管理员生成了新链接。请向邀请你的人要一个新链接。"
              : "如果你是从另一个浏览器打开确认邮件的，请把邀请链接再粘贴一次。"}
          </p>
          <PasteForm onPaste={onPaste} />
        </Shell>
      );
    case "failed":
      return (
        <Shell icon="alert" title="没加入成功">
          {/* 出错要被读屏软件立即读出（与 /team 的读取失败块一致）；朗读内容带上标题。 */}
          <p className="m-0" role="alert">
            <span className="sr-only">没加入成功。</span>
            {state.message}
          </p>
          <Button size="lg" block onClick={onRetry}>
            再加入一次
          </Button>
        </Shell>
      );
  }
}

function BackToTeam() {
  return (
    <Link href="/me/exhibitions" className={buttonClassName({ size: "lg", block: true })}>
      回到我的展会
    </Link>
  );
}

function PasteForm({ onPaste }: { onPaste?: Props["onPaste"] }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="grid gap-3"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!onPaste || busy) return;
        setBusy(true);
        try {
          await onPaste(value);
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="grid gap-2 text-meta font-bold text-ink">
        拿到新链接后粘贴到这里
        <input
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder="https://…/join#t=…"
          autoComplete="off"
          spellCheck={false}
          className={cx(
            "min-h-12 w-full rounded-md border-[1.5px] border-line-strong bg-surface px-4",
            "text-body font-normal text-ink placeholder:text-muted",
            focusRing,
          )}
        />
      </label>
      <Button type="submit" size="lg" block loading={busy} disabled={!value.trim()}>
        {busy ? "正在加入" : "加入"}
      </Button>
    </form>
  );
}

const iconStyle = {
  ok: ["bg-booth-tint text-booth-deep", "✓"],
  warn: ["bg-signal-tint text-signal-ink", "!"],
  alert: ["bg-alert-tint text-alert-ink", "!"],
  info: ["bg-flow-tint text-flow-ink", "i"],
} as const;

/** 结果页的共同布局：圆形图标 + 标题 + 说明 + 操作，和样稿 14-03/04/05 一致。 */
function Shell({
  icon,
  title,
  children,
}: {
  icon: keyof typeof iconStyle;
  title: string;
  children: ReactNode;
}) {
  const [tone, glyph] = iconStyle[icon];
  return (
    // 不再自带整屏高度和背景：/join 在未登录路由组里，页面框架（页眉、背景、页脚）由路由组负责，
    // 和 /login、/register 一样；否则两层框架叠加，页面比屏幕高、出现两种背景色（Designer R1）。
    <div className="font-sans text-body text-ink">
      <main className="mx-auto grid w-full max-w-xl gap-4 px-6 pt-8 pb-10 text-ink-2">
        <span
          aria-hidden="true"
          className={cx("grid size-11 place-items-center rounded-full text-title font-bold", tone)}
        >
          {glyph}
        </span>
        <h1 className="m-0 text-name font-bold text-ink">{title}</h1>
        {children}
      </main>
    </div>
  );
}
