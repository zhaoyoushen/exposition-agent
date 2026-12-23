"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { PublicFrame } from "@/components/public-frame";
import { AppPage } from "@/components/shell/app-page";
import { ActionBar } from "@/components/ui/action-bar";
import { Banner, bannerActionClassName } from "@/components/ui/banner";
import { Button, buttonClassName } from "@/components/ui/button";
import { cx, focusRing } from "@/components/ui/cx";
import { FieldError } from "@/components/ui/field";
import { InfoIcon } from "@/components/ui/icons";
import { Sheet } from "@/components/ui/sheet";
import type { JoinResult } from "@/lib/join-in-flight";
import { FAILURE_TEXT, RECHECK_TEXT, tokenFromText, type FailureReason } from "@/lib/team-api";
import { useDocumentTitle } from "@/lib/use-document-title";

/**
 * /join 的全部状态（docs/ux/states.md §8.1，样稿 14-03、14-04、14-05、15-01 至 15-18）。
 *
 * 纯展示组件：状态由 JoinPage 决定，/dev/join 预览页用同一组件渲染每个状态给 Designer 验收。
 * 页面框按状态分三种（§8.1“/join 的页面结构和加载态”）：
 * - 判断登录和链接期间：只有底色和“正在打开…”（通用规则“打开应用时的等待”）；
 * - 未登录（15-14、15-15、15-16）：公开页的页眉页脚；
 * - 已登录：和 /team 一样的返回条页面框，返回条“‹ 回到首页”，不显示公开页页眉。
 * 团队名只出现在登录之后（接口只对已登录、持有有效链接的人返回团队名）。
 */
export type ConfirmBanner =
  /** 结果不明确后重新核对为“可以加入”：没加入成功，请再试一次。 */
  | { kind: "not-joined" }
  /** 15-07：重新核对也失败。 */
  | { kind: "unclear"; reason: FailureReason };

export type ConfirmPhase =
  | "idle"
  /** 15-05：接受请求在路上。 */
  | "joining"
  /** 结果不明确后正在重新核对（主按钮“正在确认…”）。 */
  | "rechecking";

export type AwaitingBanner =
  { kind: "unconfirmed" } | { kind: "rejected" } | { kind: "error"; reason: FailureReason };

export type JoinViewState =
  | { kind: "opening" }
  | { kind: "signed-out" }
  | { kind: "awaiting-email"; email: string; busy?: boolean; banner?: AwaitingBanner }
  | { kind: "no-token" }
  | { kind: "checking" }
  | { kind: "check-failed"; reason: FailureReason }
  | { kind: "invalid" }
  | { kind: "has_customer_data"; teamName: string }
  | { kind: "has_other_members"; teamName: string }
  | { kind: "already_member"; teamName: string }
  | {
      kind: "confirm";
      teamName: string;
      deletesCurrentTeam: boolean;
      phase: ConfirmPhase;
      banner?: ConfirmBanner;
    }
  | { kind: "joined"; teamName: string };

export type JoinHandlers = {
  /** 粘贴新链接后先核对；返回前保持按钮加载态。 */
  onPaste?: (text: string) => Promise<void> | void;
  /** 15-06“再试一次”：重新核对。 */
  onRetryCheck?: () => void;
  onJoin?: () => void;
  onDecline?: () => void;
  /** 15-07“重新确认”：只再核对一次，不重新提交。 */
  onRecheck?: () => void;
  /** 返回条“‹ 回到首页”：同“不加入”，但不显示提示条。 */
  onBack?: () => void;
  /** 15-18“退出并换账号”。 */
  onSwitchAccount?: () => Promise<void>;
  /** 15-15“我已确认，登录”。 */
  onConfirmedLogin?: () => void;
  /** 15-15“邮箱填错了，重新注册”。 */
  onReRegister?: () => void;
};

type Props = JoinHandlers & {
  state: JoinViewState;
  /** D4：同一标签页里先前加入另一个团队（A）的结果，浮动提示条显示。 */
  joinNotice?: JoinResult | null;
  onDismissJoinNotice?: () => void;
  /** 当前登录账号的邮箱（取自登录状态，不调接口；第 28 条）。 */
  accountEmail?: string | null;
  /** 预览页用：直接打开“换一个账号”面板。 */
  initialSwitchOpen?: boolean;
};

export function JoinView(props: Props) {
  const { state } = props;
  // 网页标签标题（EA-20 第 5 条）：确认页写要加入的团队名，其余写“加入团队”。
  useDocumentTitle(state.kind === "confirm" ? `加入“${state.teamName}”` : "加入团队");
  switch (state.kind) {
    case "opening":
      // 判断登录状态和邀请链接期间只显示“正在打开…”，不先闪“正在加入团队…”（Designer e914）。
      return (
        <div className="grid min-h-dvh place-items-center bg-paper font-sans text-body text-muted">
          <p role="status" className="m-0">
            正在打开…
          </p>
        </div>
      );
    case "signed-out":
      return (
        <PublicFrame>
          <Result icon="info" title="先登录，再加入团队">
            <p className="m-0">
              登录或注册后会回到这一页继续。邀请链接只保留在这个标签页里：换了标签页或关掉了，重新点一次邀请链接就行。
            </p>
            <div className="grid gap-2">
              <Link
                href="/login?next=/join"
                className={buttonClassName({ size: "lg", block: true })}
              >
                登录
              </Link>
              <Link
                href="/register?next=/join"
                className={buttonClassName({ variant: "secondary", block: true })}
              >
                还没有账号，先注册
              </Link>
            </div>
          </Result>
        </PublicFrame>
      );
    case "awaiting-email":
      return (
        <PublicFrame>
          <AwaitingEmail {...props} state={state} />
        </PublicFrame>
      );
    default:
      return <SignedIn {...props} />;
  }
}

/** 15-15、15-16 和“登录被拒绝”：注册后等待确认邮箱。 */
function AwaitingEmail({
  state,
  onConfirmedLogin,
  onReRegister,
}: Props & { state: Extract<JoinViewState, { kind: "awaiting-email" }> }) {
  const banner = state.banner;
  return (
    <Result icon="info" title="去邮箱确认，再回到这一页">
      <p className="m-0">
        确认邮件已经发到{" "}
        <strong className="text-ink [overflow-wrap:anywhere]">{state.email}</strong>
        。在邮箱里点确认链接，然后回到这个页面，点下面的按钮继续加入。请不要关掉这一页。
      </p>
      {/* 同一屏只一条横幅：未确认是黄色，登录被拒绝和连接出错是红色。 */}
      {banner?.kind === "unconfirmed" ? (
        <Banner tone="warn" title="还没有确认。请先在邮箱里点确认链接，再回来点一次。" />
      ) : banner?.kind === "rejected" ? (
        <Banner
          tone="alert"
          title="登录没成功。这个邮箱可能以前注册过，请用原来的密码登录。"
          action={
            <Link href="/login?next=/join" className={bannerActionClassName}>
              去登录
            </Link>
          }
        />
      ) : banner?.kind === "error" ? (
        <Banner tone="alert" title={FAILURE_TEXT[banner.reason]} />
      ) : null}
      <div className="grid gap-2">
        <Button size="lg" block loading={state.busy} onClick={onConfirmedLogin}>
          {state.busy ? "正在登录" : "我已确认，登录"}
        </Button>
        <Button variant="ghost" block disabled={state.busy} onClick={onReRegister}>
          邮箱填错了，重新注册
        </Button>
      </div>
    </Result>
  );
}

/** 已登录后的状态：返回条页面框；确认页带底部操作栏。 */
function SignedIn(props: Props) {
  const { state, accountEmail, onBack } = props;
  const [switchOpen, setSwitchOpen] = useState(props.initialSwitchOpen ?? false);
  const [switching, setSwitching] = useState(false);
  // D2（EA-20 第 11 条）：结果出现时让读屏知道——焦点移到结果标题（h1，tabIndex=-1），读屏会读出标题；
  // 不用包住整页的 live 区域（会把整页再读一遍）。只在换了一种结果（或换了团队）时移动，
  // 同一种结果里的变化（加入中、横幅）不抢焦点，横幅自己有 role=alert。
  const headingKey = "teamName" in state ? `${state.kind}:${state.teamName}` : state.kind;
  useEffect(() => {
    document.querySelector<HTMLElement>("[data-join-heading]")?.focus({ preventScroll: true });
  }, [headingKey]);
  const inFlight = state.kind === "confirm" && state.phase !== "idle";
  // 第 28 条：确认页、已经是成员页、两个拒绝页显示当前账号；核对中、核对失败、
  // 没有找到邀请链接、链接无效、成功页不显示（states.md §8.1“当前账号”）。
  const showAccount =
    !!accountEmail &&
    (state.kind === "confirm" ||
      state.kind === "already_member" ||
      state.kind === "has_customer_data" ||
      state.kind === "has_other_members");
  const account = showAccount ? (
    <AccountLine email={accountEmail} disabled={inFlight} onSwitch={() => setSwitchOpen(true)} />
  ) : null;

  return (
    <AppPage
      header={<HomeBar onBack={onBack} disabled={inFlight} />}
      footer={state.kind === "confirm" ? <ConfirmBar {...props} state={state} /> : undefined}
      className="grid content-start gap-4 text-ink-2"
    >
      {account}
      <SignedInBody {...props} />
      {props.joinNotice ? (
        <JoinNoticeToast notice={props.joinNotice} onDismiss={props.onDismissJoinNotice} />
      ) : null}
      {showAccount ? (
        <Sheet
          open={switchOpen}
          onClose={() => setSwitchOpen(false)}
          busy={switching}
          title="换一个账号加入？"
          description={
            <>
              会先退出 <strong className="text-ink [overflow-wrap:anywhere]">{accountEmail}</strong>
              ，回到邀请页。邀请链接会保留，用别的账号登录后可以继续加入。
            </>
          }
        >
          <div className="grid gap-2">
            <Button
              size="lg"
              block
              loading={switching}
              onClick={async () => {
                setSwitching(true);
                try {
                  await props.onSwitchAccount?.();
                  setSwitchOpen(false);
                } finally {
                  setSwitching(false);
                }
              }}
            >
              {switching ? "正在退出" : "退出并换账号"}
            </Button>
            <Button variant="ghost" block onClick={() => setSwitchOpen(false)}>
              先不换
            </Button>
          </div>
        </Sheet>
      ) : null}
    </AppPage>
  );
}

function SignedInBody({ state, onPaste, onRetryCheck }: Props) {
  switch (state.kind) {
    case "checking":
      return (
        <Centered>
          <span
            aria-hidden="true"
            className="size-8 animate-spin rounded-full border-3 border-line border-t-booth"
          />
          <p role="status" className="m-0">
            正在核对邀请链接…
          </p>
        </Centered>
      );
    case "check-failed":
      return (
        <Result
          icon="alert"
          title={
            state.reason === "network" || state.reason === "timeout"
              ? "连接不上，没能核对邀请链接"
              : "服务器暂时出错，没能核对邀请链接"
          }
          bare
        >
          <p className="m-0" role="alert">
            邀请链接还保存在这一页。
          </p>
          <Button size="lg" block onClick={onRetryCheck}>
            再试一次
          </Button>
        </Result>
      );
    case "no-token":
      return (
        <Result icon="info" title="没有找到邀请链接" bare>
          <p className="m-0">邀请链接只保留在原来的标签页里。</p>
          <ol className="m-0 grid list-decimal gap-1.5 pl-5">
            <li>刚在邮箱里确认了注册：回到你注册时的那个页面，点“我已确认，登录”。</li>
            <li>找不到那个页面了：重新点一次邀请链接。</li>
            <li>手边有链接：粘贴到下面。</li>
          </ol>
          <PasteForm label="邀请链接" onPaste={onPaste} />
        </Result>
      );
    case "invalid":
      return (
        <Result icon="alert" title="这个邀请链接用不了" bare>
          <p className="m-0">
            它可能已经过期，或者管理员生成了新链接。请向邀请你的人要一个新链接。
          </p>
          <PasteForm label="拿到新链接后粘贴到这里" onPaste={onPaste} />
        </Result>
      );
    case "has_customer_data":
      return (
        <Result icon="warn" title={`还不能加入“${state.teamName}”`} bare>
          <p className="m-0">你现在的团队里还有客户资料或记录。一个账号只能在一个团队里。</p>
          <div className="rounded-lg bg-surface px-4 py-3.5">
            要加入新团队：先在原团队导出 Excel 留底，再删除这些客户和记录。
            <strong className="text-ink">只导出不会让你通过。</strong>
          </div>
          <GoRecord />
        </Result>
      );
    case "has_other_members":
      return (
        <Result icon="warn" title={`还不能加入“${state.teamName}”`} bare>
          <p className="m-0">你所在的团队还有其他成员，需要原团队管理员先把你移除。</p>
          <GoRecord />
        </Result>
      );
    case "already_member":
      return (
        <Result icon="ok" title={`你已经在“${state.teamName}”里了`} bare>
          <p className="m-0">不用再加入。</p>
          <GoRecord />
        </Result>
      );
    case "joined":
      return (
        <Result icon="ok" title={`已加入“${state.teamName}”`} bare>
          <p className="m-0">你现在能看到团队的全部展会和客户。</p>
          <Link href="/record" className={buttonClassName({ size: "lg", block: true })}>
            开始记录
          </Link>
        </Result>
      );
    case "confirm":
      return (
        <>
          {state.banner?.kind === "not-joined" ? (
            <Banner tone="alert" title="没加入成功，请再试一次。" />
          ) : state.banner?.kind === "unclear" ? (
            <Banner tone="alert" title="没能确认是否加入成功">
              {RECHECK_TEXT[state.banner.reason]}
            </Banner>
          ) : null}
          {/* 标题任意位置折行、不省略（15-04 长团队名）。 */}
          <h1
            data-join-heading=""
            tabIndex={-1}
            className="m-0 text-name font-bold text-ink [overflow-wrap:anywhere] focus:outline-none"
          >
            加入“{state.teamName}”？
          </h1>
          <ol className="m-0 grid list-decimal gap-2 pl-5">
            <li>加入后，团队成员能看到你之后记录的全部客户。</li>
            {state.deletesCurrentTeam ? (
              <li>
                你现在的个人团队会被删除，连同里面的展会和公司背景与术语。团队里没有客户资料和记录。
              </li>
            ) : null}
            <li>加入后不能自己退出，需要管理员把你移出。</li>
          </ol>
          {/*
           * TODO(EA-08，较晚完成者实现，第 18、19 条和 PO e661)：本机待上传数量大于 0 时
           * 显示 15-10 黄色横幅“这台手机上还有 N 条没上传的内容”，主按钮换成“处理这 N 条内容”
           * （打开 15-12 选择面板、15-13 二次确认）；数量从 >0 变为 0 时重新调用预览，
           * 不直接放开“加入”。这里需要 EA-08 的本地队列和“放弃本机内容”操作，现在还没有。
           */}
        </>
      );
    default:
      return null;
  }
}

/** 确认页底部操作栏：左“不加入”（secondary，8rem），右“加入”/“重新确认”（primary lg）。 */
function ConfirmBar({
  state,
  onJoin,
  onDecline,
  onRecheck,
}: Props & { state: Extract<JoinViewState, { kind: "confirm" }> }) {
  const busy = state.phase !== "idle";
  const unclear = state.banner?.kind === "unclear";
  const primaryLabel =
    state.phase === "joining"
      ? "正在加入"
      : state.phase === "rechecking"
        ? "正在确认…"
        : unclear
          ? "重新确认"
          : "加入";
  return (
    <ActionBar label="加入团队" className="[&>div]:grid-cols-[8rem_1fr]">
      <Button variant="secondary" disabled={busy} onClick={onDecline}>
        不加入
      </Button>
      <Button size="lg" loading={busy} onClick={unclear ? onRecheck : onJoin}>
        {primaryLabel}
      </Button>
    </ActionBar>
  );
}

/** “当前账号：邮箱”+“换一个账号”（states.md §8.1“当前账号”的位置和样子）。 */
function AccountLine({
  email,
  disabled,
  onSwitch,
}: {
  email: string;
  disabled: boolean;
  onSwitch: () => void;
}) {
  return (
    <div className="flex flex-wrap items-start justify-end gap-x-2 pt-3 text-meta">
      <p className="m-0 line-clamp-2 min-w-0 flex-1 text-muted [overflow-wrap:anywhere]">
        当前账号：<span className="font-semibold break-all text-ink-2">{email}</span>
      </p>
      <button
        type="button"
        disabled={disabled}
        onClick={onSwitch}
        aria-haspopup="dialog"
        className={cx(
          "-my-3 -mr-2 inline-flex min-h-11 cursor-pointer items-center rounded-sm bg-transparent px-2",
          "font-semibold text-current underline underline-offset-2",
          "disabled:cursor-not-allowed disabled:text-muted disabled:no-underline",
          focusRing,
        )}
      >
        换一个账号
      </button>
    </div>
  );
}

/**
 * 返回条“‹ 回到首页”：和 /team 的 BackBar 外观相同，但它是按钮——点它要先清掉邀请令牌
 * （同“不加入”，不显示提示条；第 31 条），加入进行中不可用。
 */
function HomeBar({ onBack, disabled }: { onBack?: () => void; disabled: boolean }) {
  return (
    <header className="sticky top-0 z-10 border-b border-line bg-paper pt-[env(safe-area-inset-top)]">
      <div className="mx-auto flex min-h-14 w-full max-w-xl items-center gap-2 px-2">
        <button
          type="button"
          onClick={onBack}
          disabled={disabled}
          className={cx(
            "inline-flex min-h-11 min-w-11 cursor-pointer items-center gap-1 rounded-md bg-transparent px-2",
            "text-body font-semibold text-booth-deep disabled:cursor-not-allowed disabled:text-muted",
            focusRing,
          )}
        >
          <span aria-hidden="true">‹</span>
          回到首页
        </button>
      </div>
    </header>
  );
}

/**
 * 已经是成员、两种拒绝页的按钮。跳转规则（states.md §8.1）：EA-16 把首页换成记录页后，
 * “回到我的展会”改为“去记录”，目的地改为记录页（EA-16 已合并）。
 */
function GoRecord() {
  return (
    <Link href="/record" className={buttonClassName({ size: "lg", block: true })}>
      去记录
    </Link>
  );
}

/**
 * 粘贴邀请链接（14-04、15-17）。先在页面上校验：空的、或者取不到令牌的内容不跳页、不发请求，
 * 按表单校验的字段级出错样式提示并把焦点放回输入框（tokens.md §6“表单校验”，Designer R3）；
 * 取得到令牌才交给 onPaste 去核对，服务器说无效时才到 14-04。
 */
/** 粘贴框的校验：空的、取不到令牌的给出说明，否则返回空串。 */
function pasteProblem(text: string): string {
  if (!text.trim()) return "请粘贴邀请链接。";
  return tokenFromText(text) ? "" : "这不是邀请链接，请粘贴完整的链接。";
}

function PasteForm({ label, onPaste }: { label: string; onPaste?: Props["onPaste"] }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const errorId = useId();
  return (
    <form
      className="grid gap-3"
      noValidate
      onSubmit={async (event) => {
        event.preventDefault();
        if (!onPaste || busy) return;
        const problem = pasteProblem(value);
        setError(problem);
        if (problem) {
          inputRef.current?.focus();
          return;
        }
        setBusy(true);
        try {
          await onPaste(value);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="grid gap-2">
        <label className="grid gap-2 text-meta font-bold text-ink">
          {label}
          <input
            ref={inputRef}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              // 出错提示出现以后，按输入重新校验：改对了立即去掉，没改对时说明跟着当前内容变。
              // 失去焦点时不动出错提示：否则改对后第一次点“继续”时提示消失、按钮上移，
              // 手指抬起时已经不在按钮上，这次点击就丢了（Designer N1，tokens.md 表单校验）。
              if (error) setError(pasteProblem(event.target.value));
            }}
            placeholder="https://…/join#t=…"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            className={cx(
              "min-h-12 w-full rounded-md bg-surface px-4",
              "text-body font-normal text-ink placeholder:text-muted",
              error ? "border-2 border-alert" : "border-[1.5px] border-line-strong",
              focusRing,
            )}
          />
        </label>
        {error ? <FieldError id={errorId}>{error}</FieldError> : null}
      </div>
      {/* 写“继续”不写“加入”：粘贴的链接也是先核对再到确认页，不会直接加入（15-17）。 */}
      <Button type="submit" size="lg" block loading={busy}>
        继续
      </Button>
    </form>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return <div className="grid justify-items-center gap-3 py-16 text-center">{children}</div>;
}

const iconStyle = {
  ok: ["bg-booth-tint text-booth-deep", "✓"],
  warn: ["bg-signal-tint text-signal-ink", "!"],
  alert: ["bg-alert-tint text-alert-ink", "!"],
  info: ["bg-flow-tint text-flow-ink", "i"],
} as const;

/**
 * 结果页的共同写法：圆形图标 + 标题 + 说明 + 操作（样稿 14-03/04/05、15-14/15/17）。
 * bare：已登录页面框（AppPage）里已经有 main 和留白，只输出内容；
 * 否则（未登录，公开页页眉页脚之间）自带 main 和留白。
 */
function Result({
  icon,
  title,
  children,
  bare = false,
}: {
  icon: keyof typeof iconStyle;
  title: string;
  children: ReactNode;
  bare?: boolean;
}) {
  const [tone, glyph] = iconStyle[icon];
  const content = (
    <>
      <span
        aria-hidden="true"
        className={cx("grid size-11 place-items-center rounded-full text-title font-bold", tone)}
      >
        {glyph}
      </span>
      <h1
        data-join-heading=""
        tabIndex={-1}
        className="m-0 text-name font-bold text-ink [overflow-wrap:anywhere] focus:outline-none"
      >
        {title}
      </h1>
      {children}
    </>
  );
  if (bare) return <div className="grid gap-4 pt-3">{content}</div>;
  return (
    <div className="font-sans text-body text-ink">
      <main className="mx-auto grid w-full max-w-xl gap-4 px-6 pt-8 pb-10 text-ink-2">
        {content}
      </main>
    </div>
  );
}

/**
 * D4：A 的结果（Designer 2026-12-23）。浮动提示条，不放在 B 的页面里当横幅（B 的页面可能有自己的横幅，
 * 同一屏只能有一条）：
 * - 已加入：“你已加入“A”。”，4 秒自动消失；
 * - 被拒绝：“没有加入“A”。”后面接原因，不自动消失，右侧“知道了”；
 * - 不确定：“没能确认是否已加入“A”。”，不自动消失，右侧“查看团队”（到 /team）。
 *
 * TODO(EA-20，PR #41 合并后)：换成 PR #41 的 FloatingToast，并给它加“不自动消失 + 一个动作按钮”的变体
 * （EA-08 复用）。在那之前用这个外观相同的临时实现（tokens.md §6 Toast：ink 底白字、z-30）。
 */
function JoinNoticeToast({ notice, onDismiss }: { notice: JoinResult; onDismiss?: () => void }) {
  useEffect(() => {
    if (notice.kind !== "joined") return;
    const timer = window.setTimeout(() => onDismiss?.(), 4000);
    return () => window.clearTimeout(timer);
  }, [notice, onDismiss]);
  const text =
    notice.kind === "joined"
      ? `你已加入“${notice.teamName}”。`
      : notice.kind === "not_joined"
        ? `没有加入“${notice.teamName}”。${notice.reason ?? ""}`
        : `没能确认是否已加入“${notice.teamName}”。`;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+6rem)] z-30 px-4">
      <div
        role={notice.kind === "joined" ? "status" : "alert"}
        className="pointer-events-auto mx-auto flex max-w-xl items-center gap-2 rounded-md bg-ink py-1 pr-1.5 pl-4 text-meta text-white"
      >
        <span className="shrink-0">
          <InfoIcon />
        </span>
        <p className="m-0 min-w-0 flex-1 py-2 [overflow-wrap:anywhere]">{text}</p>
        {notice.kind === "not_joined" ? (
          <button
            type="button"
            onClick={onDismiss}
            className={cx(
              "inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-sm bg-transparent px-2.5 font-bold text-white underline underline-offset-2",
              focusRing,
            )}
          >
            知道了
          </button>
        ) : notice.kind === "unknown" ? (
          <Link
            href="/team"
            className={cx(
              "inline-flex min-h-11 shrink-0 items-center rounded-sm px-2.5 font-bold text-white underline underline-offset-2",
              focusRing,
            )}
          >
            查看团队
          </Link>
        ) : null}
      </div>
    </div>
  );
}
