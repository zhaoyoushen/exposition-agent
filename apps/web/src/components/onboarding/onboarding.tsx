"use client";

/**
 * 上手引导（EA-21；样稿 13，states.md §7）。整页，不带顶部条和底部导航。
 *
 * - 第 1 步“建展会”只在团队里还没有展会时出现（进入引导那一刻判断，和角色、是否新注册无关）；
 *   就是“我的 › 新建展会”的表单和提交过程（`useCreateExhibition`），多一个“先跳过”；
 * - 第 2 步“试录 10 秒”只检查麦克风（`useMicTrial`），不保存、不上传；
 * - 只有用第 2 步的按钮离开时才调用 `onLeave`（由 `OnboardingGate` 记下“引导做过”并回到“记录”首页）。
 *   做到一半关掉不记，下次再出现；那时已经建好展会就只出试录一步。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useDocumentTitle } from "@/lib/use-document-title";
import { CREATE_REFUSED, FORM_ID, useCreateExhibition } from "../exhibitions/exhibition-editor";
import { ExhibitionForm } from "../exhibitions/exhibition-form";
import { AppPage } from "../shell/app-page";
import { useShell } from "../shell/shell-provider";
import { ActionBar } from "../ui/action-bar";
import { Button } from "../ui/button";
import { cx } from "../ui/cx";
import { SaveProblemBanner } from "../ui/save-problem-banner";
import { SubmitBar } from "../ui/submit-bar";
import { useMicTrial, type TrialResult } from "./use-mic-trial";

export function Onboarding({ onLeave }: { onLeave: () => void }) {
  const { exhibitions, current } = useShell();
  // 进入引导那一刻定下来：第 1 步建好展会后列表里就有展会了，进度仍然要写“2 / 2”。
  const [twoSteps] = useState(exhibitions.length === 0);
  const [step, setStep] = useState<1 | 2>(twoSteps ? 1 : 2);
  if (step === 1) return <CreateStep onNext={() => setStep(2)} />;
  return (
    <TrialStep
      progress={twoSteps}
      // 离开引导时有没有当前展会：没有的话首页是“先建一个展会”或“先选一个展会”，还不能马上记录。
      // 第 1 步刚建好的展会已经是当前展会。用外壳已经知道的，不为此多发请求。
      canRecord={current !== null}
      // 从第 1 步过来时把焦点放到新标题上，读屏和键盘从这一步的开头继续。
      focusTitle={twoSteps}
      onLeave={onLeave}
    />
  );
}

/** 进度：细条加“1 / 2”，读屏读“第 1 步，共 2 步”。 */
function StepLine({ step }: { step: 1 | 2 }) {
  return (
    <div
      role="group"
      aria-label={`第 ${step} 步，共 2 步`}
      className="mb-3.5 mt-1 flex items-center gap-2.5"
    >
      <div aria-hidden="true" className="flex flex-1 gap-1.5">
        <i className="h-1 flex-1 rounded-sm bg-booth" />
        <i className={cx("h-1 flex-1 rounded-sm", step === 2 ? "bg-booth" : "bg-line")} />
      </div>
      <span aria-hidden="true" className="font-num text-meta font-semibold text-muted">
        {step} / 2
      </span>
    </div>
  );
}

function Title({ children, focus = false }: { children: ReactNode; focus?: boolean }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  return (
    <h1 ref={ref} tabIndex={-1} className="m-0 mb-1.5 text-name font-bold outline-none">
      {children}
    </h1>
  );
}

/** 第 1 步 · 建展会（13-01、13-02）。保存成功后进第 2 步，不去“记录”首页。 */
function CreateStep({ onNext }: { onNext: () => void }) {
  const { refused, goLogin } = useShell();
  const { receipt, submit, recheck, label } = useCreateExhibition(onNext);
  useDocumentTitle("先建你要去的展会");
  const text = label("下一步：试录 10 秒");
  return (
    <AppPage
      footer={
        <SubmitBar
          label="上手引导操作"
          refused={
            refused && !receipt.busy
              ? { body: CREATE_REFUSED, unknown: receipt.unknown, onLogin: goLogin }
              : null
          }
        >
          {receipt.unknown && !receipt.busy ? (
            <Button size="lg" block onClick={() => void recheck()}>
              {text}
            </Button>
          ) : (
            <Button type="submit" form={FORM_ID} size="lg" block loading={receipt.busy}>
              {text}
            </Button>
          )}
          {/* 保存中和“正在确认…”时点不动；“查询也失败”时照常可点（states.md §7）。 */}
          <Button variant="ghost" block disabled={receipt.busy} onClick={onNext}>
            先跳过
          </Button>
        </SubmitBar>
      }
    >
      <StepLine step={1} />
      <Title>先建你要去的展会</Title>
      <p className="m-0 mb-4 text-ink-2">记下的客户都归到这个展会。之后可以再建。</p>
      <SaveProblemBanner
        problem={refused && !receipt.busy ? null : receipt.problem}
        verb="建"
        keep="填的内容还在。"
        className="mb-4"
      />
      <ExhibitionForm
        formId={FORM_ID}
        locked={receipt.busy || receipt.unknown}
        refused={refused}
        onSubmit={(values) => void submit(values)}
      />
    </AppPage>
  );
}

type Tone = "done" | "alert" | "flow";

const ICON: Record<Tone, [string, string]> = {
  done: ["bg-booth-tint text-booth-deep", "✓"],
  alert: ["bg-alert-tint text-alert-ink", "!"],
  flow: ["bg-flow-tint text-flow-ink", "i"],
};

/**
 * 各种结果的图标、标题和正文。四种打不开和“没听到声音”沿用首页横幅和录音屏现有的句子，从第一个标点处
 * 分成标题和正文（Designer 2026-12-30）；“被占着”一句里“程序”改成“应用”（PO 2026-12-30，首页横幅同改）。
 */
const RESULT: Record<TrialResult, { tone: Tone; title: string; body: string }> = {
  ok: {
    tone: "done",
    title: "麦克风能用，声音收到了。",
    body: "在展位上也这样说就行：公司和人、要什么、数量价格、下一步。",
  },
  silent: { tone: "alert", title: "没听到声音", body: "请靠近手机说话，或检查是否连着耳机。" },
  denied: {
    tone: "alert",
    title: "浏览器不让用麦克风",
    body: "可以先打字。要录音，请在浏览器的网站设置里允许使用麦克风，再点“再试一次”。",
  },
  missing: { tone: "alert", title: "没有找到麦克风", body: "请连接设备后再试一次，也可以先打字。" },
  busy: {
    tone: "alert",
    title: "麦克风暂时用不了",
    body: "请关闭占用麦克风的应用后再试一次，也可以先打字。",
  },
  other: { tone: "alert", title: "没能开始录音", body: "请再试一次，也可以先打字。" },
  unmeasurable: {
    tone: "flow",
    title: "麦克风已经允许",
    body: "这台手机显示不了音量，没法检查声音。可以直接开始记录。",
  },
};

/** 没有当前展会时，“量不了音量”不承诺马上能记录（13-13，PR #70）。 */
const UNMEASURABLE_NO_EXHIBITION = "这台手机显示不了音量，没法检查声音。";

const block = "grid justify-items-center gap-2.5 rounded-lg bg-surface px-4.5 py-5 text-center";

/**
 * 第 2 步 · 试录（13-03、13-04、13-06 至 13-14）。
 *
 * - `progress`：引导有两步时显示“2 / 2”；只有这一步时不显示进度；
 * - `canRecord`：离开引导时有没有当前展会。没有时按钮换说法（“完成”“先跳过”），不承诺马上能记录：
 *   团队里一个展会都没有（第 1 步是跳过的），或者有展会但还没选出当前展会（被邀请的成员从没打开过
 *   展会、展会还没开始；QA EA-QA-41 第 1 条，Designer 2026-12-30）。按钮写的要和点下去到的地方一致；
 *   引导不替用户选展会；
 * - “开始试录”必须由用户点（iOS Safari 没有用户的点按不能量音量）；“再试一次”直接开始新的一次；
 * - 结果和“正在试录”放在同一个 `role="status"` 的容器里：容器一直在，内容变了读屏才会播报。
 *   倒计时和电平条 `aria-hidden`，不逐秒读。
 */
function TrialStep({
  progress,
  canRecord,
  focusTitle,
  onLeave,
}: {
  progress: boolean;
  canRecord: boolean;
  focusTitle: boolean;
  onLeave: () => void;
}) {
  const { state, start, cancel } = useMicTrial();
  useDocumentTitle("试录 10 秒");
  const result = state.phase === "result" ? state.result : null;
  const waiting = state.phase === "idle" || state.phase === "opening";
  const leave = () => {
    cancel();
    onLeave();
  };
  const usable = result === "ok" || result === "unmeasurable";
  const view = result ? RESULT[result] : null;

  let primary: ReactNode;
  let secondary: ReactNode = null;
  if (state.phase === "listening") {
    primary = (
      <Button size="lg" block loading>
        正在试录
      </Button>
    );
  } else if (waiting) {
    primary = (
      <Button size="lg" block loading={state.phase === "opening"} onClick={() => void start()}>
        开始试录
      </Button>
    );
  } else if (usable) {
    primary = (
      <Button size="lg" block onClick={leave}>
        {canRecord ? "开始记录客户" : "完成"}
      </Button>
    );
  } else {
    primary = (
      <Button size="lg" block onClick={() => void start()}>
        再试一次
      </Button>
    );
  }
  if (result === "ok")
    secondary = (
      <Button variant="ghost" block onClick={() => void start()}>
        再试一次
      </Button>
    );
  else if (result !== "unmeasurable")
    secondary = (
      <Button variant="ghost" block onClick={leave}>
        {result && canRecord ? "先跳过，用打字记录" : "先跳过"}
      </Button>
    );

  return (
    <AppPage
      footer={
        <ActionBar label="上手引导操作">
          {primary}
          {secondary}
        </ActionBar>
      }
    >
      {progress ? <StepLine step={2} /> : null}
      <Title focus={focusTitle}>试录 10 秒</Title>
      {waiting ? (
        <p className="m-0 mb-2 text-ink-2">点“开始试录”后随便说一句话，10 秒后自动结束。</p>
      ) : null}
      <p className="m-0 mb-4 text-ink-2">只检查麦克风，这段不会保存，也不会上传。</p>
      {waiting ? (
        <p className="m-0 text-meta text-muted">浏览器问能不能用麦克风时，请选“允许”。</p>
      ) : null}
      <div role="status">
        {state.phase === "listening" ? (
          <div className={block}>
            <span className="sr-only">正在试录</span>
            <p aria-hidden="true" className="m-0 font-num text-5xl/none font-bold tabular-nums">
              {state.secondsLeft}
              <small className="ml-1 font-sans text-body font-semibold">秒</small>
            </p>
            <div aria-hidden="true" className="h-2 w-48 overflow-hidden rounded-full bg-line">
              <div
                className="h-full rounded-full bg-booth transition-[width]"
                style={{ width: `${Math.round(state.level * 100)}%` }}
              />
            </div>
            <p aria-hidden="true" className="m-0 text-ink-2">
              随便说一句话，到时自动结束。
            </p>
          </div>
        ) : view ? (
          <div className={block} data-trial-result={result}>
            <span
              aria-hidden="true"
              className={cx(
                "grid size-11 place-items-center rounded-full text-title font-bold",
                ICON[view.tone][0],
              )}
            >
              {ICON[view.tone][1]}
            </span>
            <h2 className="m-0 text-title font-bold">{view.title}</h2>
            <p className="m-0 text-ink-2">
              {result === "unmeasurable" && !canRecord ? UNMEASURABLE_NO_EXHIBITION : view.body}
            </p>
          </div>
        ) : null}
      </div>
    </AppPage>
  );
}
