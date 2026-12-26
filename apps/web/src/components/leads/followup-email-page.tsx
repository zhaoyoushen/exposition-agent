"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { dataUseNotice } from "@/content/data-use-notice";
import { ApiError } from "@/lib/api-client";
import {
  copyText,
  CUSTOMER_EMAIL,
  emailFailureText,
  keptDraftFailureText,
  openMailApp,
  openPlan,
  SENDER_ITEMS,
  TOO_OFTEN,
  UNCHANGED,
  usedFieldsText,
  writeFollowupEmail,
  writtenTooOften,
  type FollowupEmail,
} from "@/lib/followup-email";
import { useDocumentTitle } from "@/lib/use-document-title";
import { AppPage, BackBar } from "../shell/app-page";
import { useShell } from "../shell/shell-provider";
import { ActionBar } from "../ui/action-bar";
import { Banner, bannerActionBelowClassName } from "../ui/banner";
import { Button, buttonClassName } from "../ui/button";
import { Card } from "../ui/card";
import { FloatingToast } from "../ui/floating-toast";
import { AlertIcon, SpinnerIcon } from "../ui/icons";

/**
 * 英文跟进邮件草稿（EA-10；states.md §6，样稿 07-01、12-04、12-05，Designer 2026-12-25 定稿）。
 *
 * - 每次打开都重新生成，草稿不保存、不能在页面里改；从资料页回来是重新打开，也会重新生成。
 * - 系统不代发：只有“复制全文”和“用手机邮箱打开”。
 * - 复制失败时选中全文让用户长按复制；局域网 http 打开时浏览器没有剪贴板接口，也走这条。
 */
export function FollowupEmailPage({ leadId }: { leadId: string }) {
  const { me } = useShell();
  const [email, setEmail] = useState<FollowupEmail | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [toast, setToast] = useState<string | null>(null);
  // 复制失败、已帮用户选中全文：提示条留到选中被取消（样稿 24-08）。
  const [selecting, setSelecting] = useState(false);
  // 操作栏上方的提示，不自动消失：正文太长时“用手机邮箱打开”的结果（Designer 2026-12-25），
  // 或重新生成失败的原因。
  const [notice, setNotice] = useState<"copied" | "failed" | { reason: unknown } | null>(null);
  // 最近写好的一封：重新生成失败时放回来，不丢已有的草稿（Designer 2026-12-25）。
  const last = useRef<FollowupEmail | null>(null);
  const attempt = useRef(0);
  const started = useRef(false);
  const letter = useRef<HTMLDivElement>(null);
  useDocumentTitle("跟进邮件草稿");

  /** 去掉操作栏上方的提示；还没返回的那次复制作废，之后不再显示它的结果。 */
  const clearNotice = useCallback(() => {
    attempt.current += 1;
    setNotice(null);
  }, []);

  const generate = useCallback(async () => {
    clearNotice();
    setEmail(null);
    setError(null);
    setToast(null);
    setSelecting(false);
    try {
      last.current = await writeFollowupEmail(leadId);
      setEmail(last.current);
    } catch (reason) {
      // 客户已删除或服务器明确拒绝：原来的草稿也不能用了，换成整页说明，之后也不放回来。
      if (missingLead(reason) || refusedByServer(reason)) last.current = null;
      if (last.current) {
        setEmail(last.current);
        setNotice({ reason });
        return;
      }
      setError(reason ?? new Error());
    }
  }, [clearNotice, leadId]);

  useEffect(() => {
    // 每次生成都调用一次模型：开发模式下 effect 会跑两遍，只发第一次。
    if (started.current) return;
    started.current = true;
    void generate();
  }, [generate]);

  useEffect(() => {
    if (!selecting) return;
    const check = () => {
      if (!window.getSelection()?.isCollapsed) return;
      setSelecting(false);
      setToast(null);
    };
    document.addEventListener("selectionchange", check);
    return () => document.removeEventListener("selectionchange", check);
  }, [selecting]);

  function selectLetter() {
    const selection = window.getSelection();
    if (!letter.current || !selection) return;
    selection.selectAllChildren(letter.current);
  }

  async function copy(text: string): Promise<boolean> {
    try {
      // 没有剪贴板接口时这里抛 TypeError，和被浏览器拒绝一样处理。
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  async function copyAll(current: FollowupEmail) {
    const left = current.placeholders.length;
    clearNotice();
    setSelecting(false);
    if (!(await copy(copyText(current)))) {
      selectLetter();
      setSelecting(true);
      setToast("没能自动复制，已帮你选中全文，请长按复制。");
    } else if (left) setToast(`已复制。还有 ${left} 处方括号 [ ] 没填，发出前请改掉。`);
    else setToast("已复制，可以粘贴到邮箱或微信");
  }

  /**
   * 正文太长时，复制和打开邮箱在同一次点按里发起，不等复制的结果：
   * 等待之后浏览器可能不再把打开邮箱当成用户的点按而拦下（架构师 2026-12-25）。
   */
  function openMail(current: FollowupEmail) {
    const plan = openPlan(current);
    clearNotice();
    if (plan.copyBody) {
      const mine = attempt.current;
      void copy(current.body).then((done) => {
        if (attempt.current === mine) setNotice(done ? "copied" : "failed");
      });
    }
    openMailApp(plan.url);
  }

  return (
    <AppPage
      header={
        <BackBar
          href={`/leads/${leadId}`}
          label="这位客户"
          title="跟进邮件草稿"
          trailing={
            <span className="rounded-full bg-neutral-tint px-2.5 py-1 text-label font-semibold text-ink-2">
              英文
            </span>
          }
        />
      }
      footer={
        error ? undefined : (
          <ActionBar label="邮件草稿操作">
            {notice === "copied" ? (
              <Banner tone="info" title="正文太长，没有带进邮箱。">
                已经复制好，到邮箱里粘贴。
              </Banner>
            ) : notice === "failed" ? (
              <Banner tone="alert" title="正文太长，没有带进邮箱，也没复制成功。">
                点“复制全文”，再到邮箱里粘贴。
              </Banner>
            ) : notice && writtenTooOften(notice.reason) ? (
              <Banner tone="warn" title={TOO_OFTEN}>
                {UNCHANGED}
              </Banner>
            ) : notice ? (
              <Banner tone="alert" title="没能重新生成，原来的草稿还在">
                {keptDraftFailureText(notice.reason)}
              </Banner>
            ) : null}
            <div className="grid grid-cols-[8rem_1fr] gap-2">
              <Button
                variant="secondary"
                size="lg"
                disabled={!email}
                onClick={() => void generate()}
              >
                重新生成
              </Button>
              <Button size="lg" disabled={!email} onClick={() => email && void copyAll(email)}>
                复制全文
              </Button>
            </div>
            <Button
              variant="ghost"
              block
              disabled={!email}
              onClick={() => email && openMail(email)}
            >
              用手机邮箱打开
            </Button>
            <p className="m-0 text-center text-label text-muted">
              没反应的话，用“复制全文”再粘贴到邮箱。
            </p>
          </ActionBar>
        )
      }
      className="grid content-start gap-3"
    >
      <FloatingToast text={toast} stays={selecting} onHide={() => setToast(null)} />
      {missingLead(error) ? (
        // 客户已被删除：照客户详情读取失败的写法（lead-detail.tsx）。
        <div className="grid justify-items-start gap-2">
          <p role="alert" className="error-message m-0">
            {emailFailureText(error)}
          </p>
          <Button variant="secondary" onClick={() => void generate()}>
            再试一次
          </Button>
        </div>
      ) : error ? (
        <div role="alert" className="grid justify-items-center gap-3 px-4 py-10 text-center">
          <span className="grid size-12 place-items-center rounded-full bg-alert-tint text-alert-ink [&_svg]:size-6">
            <AlertIcon />
          </span>
          <h2 className="m-0 text-title font-bold">草稿没写出来</h2>
          <p className="m-0 max-w-xs text-ink-2">{emailFailureText(error)}</p>
          {refusedByServer(error) ? (
            <Link
              href={`/leads/${leadId}`}
              className={buttonClassName({ variant: "secondary", block: true })}
            >
              回到客户资料
            </Link>
          ) : (
            <Button block onClick={() => void generate()}>
              再试一次
            </Button>
          )}
        </div>
      ) : !email ? (
        <Writing />
      ) : (
        <>
          <MissingSender email={email} canEditTeam={me?.team.can_edit === true} />
          <Card as="article" aria-label="邮件草稿" className="[overflow-wrap:anywhere]">
            <p className="m-0 text-meta text-muted">
              To{" "}
              {email.to ? (
                <b className="font-semibold text-ink">{email.to}</b>
              ) : (
                <Placeholder text={CUSTOMER_EMAIL} />
              )}
            </p>
            {email.to ? null : <p className="m-0 mt-1 text-label text-muted">客户资料里没有邮箱</p>}
            {/* 复制失败时选中这一块：主题和正文，不含收件人。 */}
            <div ref={letter} lang="en">
              <p className="m-0 mb-3 border-b border-line pb-2.5 text-meta text-muted">
                Subject <b className="font-semibold text-ink">{email.subject}</b>
              </p>
              {email.body.split("\n\n").map((paragraph, index) => (
                <p key={index} className="m-0 mb-3 whitespace-pre-wrap last:mb-0">
                  <Marked text={paragraph} placeholders={email.placeholders} />
                </p>
              ))}
            </div>
          </Card>
          <p className="mx-1 my-0 text-meta text-muted">
            {usedFieldsText(email.used_fields)}
            {dataUseNotice(me?.data_flow ?? null).emailNote}
          </p>
        </>
      )}
    </AppPage>
  );
}

const missingLead = (error: unknown) => error instanceof ApiError && error.status === 404;

/** 服务器明确拒绝（没确认过、已存资料格式不对）：再试也一样，所以只给回去的路（Designer 2026-12-25）。 */
const refusedByServer = (error: unknown) => error instanceof ApiError && error.status === 409;

/** 生成中（12-04）：一行说明加邮件骨架。 */
function Writing() {
  return (
    <div aria-busy="true" className="grid gap-3">
      <p role="status" className="mx-1 my-0 flex items-center gap-2 text-ink-2">
        {/* flex：旋转圈是 span，放在行内元素里宽高和旋转都不生效。 */}
        <span className="flex text-flow">
          <SpinnerIcon size="md" />
        </span>
        正在根据已确认资料写草稿，大约 10 秒
      </p>
      <Card aria-hidden="true" className="grid gap-4">
        {[["w-3/5", "w-4/5"], ["w-2/5"], ["w-4/5", "w-4/5", "w-3/5"], ["w-4/5", "w-2/5"]].map(
          (lines, index) => (
            <div key={index} className="grid gap-2">
              {lines.map((width, line) => (
                <span
                  key={line}
                  className={`h-3.5 rounded-sm bg-neutral-tint motion-safe:animate-pulse ${width}`}
                />
              ))}
            </div>
          ),
        )}
      </Card>
    </div>
  );
}

/** 缺发件人资料的提醒（07-01）：只列没填的；公司英文名只有管理员能去填。 */
function MissingSender({ email, canEditTeam }: { email: FollowupEmail; canEditTeam: boolean }) {
  const missing = SENDER_ITEMS.filter((item) => email.placeholders.includes(item.placeholder));
  if (!missing.length) return null;
  const company = missing.some((item) => item.placeholder === "[Company Name]");
  const personal = missing.length > (company ? 1 : 0);
  const links = [
    ...(personal ? [["/me/sender", "去填写"]] : []),
    ...(company && canEditTeam ? [["/me/company", "填公司英文名"]] : []),
  ];
  return (
    <Banner
      tone="warn"
      title={`还差 ${missing.length} 项发件人资料`}
      actionPlacement="below"
      action={
        links.length ? (
          <div className="flex flex-wrap gap-x-3">
            {links.map(([href, label]) => (
              <Link key={href} href={href} className={bannerActionBelowClassName}>
                {label}
              </Link>
            ))}
          </div>
        ) : undefined
      }
    >
      没填：{missing.map((item) => item.label).join("、")}
      。邮件里用黄色占位符标出了，发出前请替换。
      {company && !canEditTeam ? "公司英文名请管理员填写。" : null}
    </Banner>
  );
}

function Placeholder({ text }: { text: string }) {
  return (
    <mark className="rounded-sm border-[1.5px] border-dashed border-signal bg-signal-tint px-1 font-bold text-signal-ink">
      {text}
    </mark>
  );
}

/** 把服务器列出的占位符标黄；方括号本身就是要复制出去的原文。 */
function Marked({ text, placeholders }: { text: string; placeholders: string[] }) {
  return text
    .split(/(\[[^\]\n]+\])/)
    .map((part, index) =>
      placeholders.includes(part) ? <Placeholder key={index} text={part} /> : part,
    );
}
