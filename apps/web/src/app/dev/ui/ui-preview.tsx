"use client";

import { useState, type ReactNode } from "react";
import { ActionBar } from "@/components/ui/action-bar";
import { Banner, BannerAction } from "@/components/ui/banner";
import { Button, buttonClassName } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Sheet } from "@/components/ui/sheet";
import { StatusChip } from "@/components/ui/status-chip";

/** 预览区块：一个小标题 + 示例。只为预览页服务。 */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="grid gap-2">
      <h2 className="m-0 px-1 text-meta font-semibold text-muted">{title}</h2>
      {children}
    </section>
  );
}

/**
 * 所有基础组件的示例。使用实际组件，不复制样式；视觉值已由 Designer 确认（docs/ux/tokens.md §7）。
 * 整页用 font-sans（Barlow + 系统中文黑体）和方向 A 的展厅灰底，和现有页面隔离。
 */
export function UiPreview() {
  const [sheetOpen, setSheetOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  return (
    <div className="bg-paper font-sans text-body text-ink">
      <main className="mx-auto grid w-full max-w-xl gap-6 px-4 pt-4 pb-6">
        <header className="grid gap-1">
          <h1 className="m-0 text-title font-bold">基础组件预览</h1>
          <p className="m-0 text-meta text-ink-2">
            EA-15 · 方向 A「展位信号」·{" "}
            <span className="font-num tabular-nums">03-12 10:14 · 00:27</span>
          </p>
        </header>

        <Section title="按钮 Button">
          <Card className="grid gap-3">
            <Button variant="primary" size="lg" block>
              存下来
            </Button>
            <div className="grid grid-cols-[8rem_1fr] gap-2">
              <Button variant="secondary">存草稿</Button>
              <Button variant="primary">确认客户资料</Button>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="ghost">取消</Button>
              <Button variant="danger">删除这条记录</Button>
              <Button variant="primary" disabled>
                确认客户资料
              </Button>
              <a href="#status" className={buttonClassName({ variant: "secondary" })}>
                链接外观
              </a>
            </div>
            <Button
              loading={saving}
              block
              onClick={() => {
                setSaving(true);
                window.setTimeout(() => setSaving(false), 2000);
              }}
            >
              {saving ? "正在保存" : "点一下看加载态"}
            </Button>
            <Button loading block>
              正在整理
            </Button>
          </Card>
        </Section>

        <Section title="状态标签 StatusChip">
          <Card id="status" className="flex flex-wrap gap-2">
            <StatusChip tone="local">在手机上</StatusChip>
            <StatusChip tone="processing">整理中</StatusChip>
            <StatusChip tone="review">待确认</StatusChip>
            <StatusChip tone="confirmed">已确认</StatusChip>
            <StatusChip tone="failed">整理失败</StatusChip>
            <StatusChip tone="note">时间已校正</StatusChip>
          </Card>
        </Section>

        <Section title="横幅 Banner">
          <Banner tone="warn" title="3 条还在手机上" action={<BannerAction>立即同步</BannerAction>}>
            连上网络后会自动上传。
          </Banner>
          <Banner tone="alert" title="1 条明天删除">
            它在手机上已存了 6 天，请尽快同步。
          </Banner>
          <Banner tone="info" title="正在整理 2 位客户" />
        </Section>

        <Section title="卡片 Card + 空状态 EmptyState">
          <Card as="article">
            <p className="m-0 text-name font-bold">Müller GmbH</p>
            <p className="m-0 text-meta text-muted">
              Anna Müller · 德国 · <span className="font-num">10:14</span>
            </p>
          </Card>
          <Card padded={false}>
            <EmptyState
              title="这个展会还没有客户"
              description="录一段话或拍一张名片，就会出现在这里。"
              action={<Button>说一位客户</Button>}
            />
          </Card>
        </Section>

        <Section title="数字 font-num tabular-nums">
          <Card className="grid gap-1">
            <p className="m-0 font-num text-timer font-bold tabular-nums">00:27</p>
            <p className="m-0 font-num text-timer font-bold tabular-nums">11:11</p>
            <p className="m-0 font-num text-meta tabular-nums text-muted">03-12 10:14</p>
          </Card>
        </Section>

        <Section title="底部面板 Sheet">
          <Card>
            <Button variant="secondary" onClick={() => setSheetOpen(true)}>
              打开底部面板
            </Button>
          </Card>
          <Sheet
            open={sheetOpen}
            onClose={() => setSheetOpen(false)}
            title="这段话里有 2 位客户"
            description="要拆成两条记录分别整理吗？"
          >
            <div className="grid gap-2">
              <Button size="lg" block onClick={() => setSheetOpen(false)}>
                拆成两条
              </Button>
              <Button variant="ghost" block onClick={() => setSheetOpen(false)}>
                保持一条
              </Button>
            </div>
          </Sheet>
        </Section>

        {/* 撑高页面，演示 ActionBar 在滚动时贴住视口底部。 */}
        <div aria-hidden="true" className="h-[60vh]" />
      </main>

      <ActionBar label="确认操作">
        <div className="grid grid-cols-[8rem_1fr] gap-2">
          <Button variant="secondary">存草稿</Button>
          <Button size="lg">确认客户资料</Button>
        </div>
      </ActionBar>
    </div>
  );
}
