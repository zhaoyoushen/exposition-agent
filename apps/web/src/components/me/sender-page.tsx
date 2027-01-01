"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  getSenderProfile,
  saveSenderProfile,
  type SenderField,
  type SenderProfile,
} from "@/lib/sender-profile";
import { SETTINGS_REFUSED } from "@/lib/failure-text";
import { useKeepPage } from "@/lib/local-queue/unsaved-capture";
import { FAILURE_TEXT, failureReason, type FailureReason } from "@/lib/team-api";
import { limitMessage } from "@/lib/text-limits";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useReceiptSave, type SaveDone } from "@/lib/use-receipt-save";
import { AppPage, BackBar } from "../shell/app-page";
import { useShell } from "../shell/shell-provider";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Field, inputClassName } from "../ui/field";
import { FloatingToast } from "../ui/floating-toast";
import { AlertIcon } from "../ui/icons";
import { SaveProblemBanner } from "../ui/save-problem-banner";
import { SubmitBar } from "../ui/submit-bar";

/** 两个字段的上限（架构师 2026-12-25）：先去首尾空白，再按 Unicode 字符计，和服务器一致。 */
const FIELDS: { key: SenderField; max: number }[] = [
  { key: "sender_name", max: 100 },
  { key: "email_signature", max: 500 },
];

type Errors = Partial<Record<SenderField, string>>;

function changedFields(values: SenderProfile, saved: SenderProfile): Partial<SenderProfile> {
  const changes: Partial<SenderProfile> = {};
  for (const { key } of FIELDS) {
    const next = values[key].trim();
    if (next !== saved[key].trim()) changes[key] = next;
  }
  return changes;
}

/**
 * “我的 › 发件人资料”（EA-10，Designer 2026-12-25 定稿第三节）：写法和“公司背景与术语”页相同。
 *
 * 和那一页的差别：PATCH /profile 没有提交回执。结果不明确时重新读取 /profile，值和发出的一样就算
 * 已保存，不一样就让用户再保存（架构师 2026-12-25）。重复保存同样的值没有副作用，所以不需要编号。
 */
export function SenderPage() {
  const { noteSenderName, refused, goLogin } = useShell();
  const [saved, setSaved] = useState<SenderProfile | null>(null);
  const [values, setValues] = useState<SenderProfile | null>(null);
  const [loadError, setLoadError] = useState<FailureReason | null>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [notice, setNotice] = useState("");
  const formRef = useRef<HTMLFormElement>(null);
  const sent = useRef<Partial<SenderProfile>>({});
  useDocumentTitle("发件人资料");

  // 套用回执工具的流程，只把“按编号查询”换成“重新读取并比对”。
  const compare = useCallback(async (ids: string[]) => {
    const row = await getSenderProfile();
    const same = FIELDS.every(
      ({ key }) => sent.current[key] === undefined || row[key] === sent.current[key],
    );
    return { accepted: same ? ids : [] };
  }, []);
  const submission = useReceiptSave<SenderProfile>(compare);

  const show = useCallback(
    (row: SenderProfile) => {
      const next = { sender_name: row.sender_name, email_signature: row.email_signature };
      // 外壳也记一份英文姓名：填好后回到首页，“填写发件人资料”提示卡马上消失（EA-21）。
      noteSenderName(next.sender_name);
      setSaved(next);
      setValues(next);
      setErrors({});
    },
    [noteSenderName],
  );

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      show(await getSenderProfile());
    } catch (error) {
      setLoadError(failureReason(error));
    }
  }, [show]);

  useEffect(() => {
    // 在 effect 里发起首次读取是本项目页面的既有写法（见 company-page.tsx）。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  function edit(key: SenderField, max: number, value: string) {
    setValues((old) => (old ? { ...old, [key]: value } : old));
    setErrors((old) => ({ ...old, [key]: limitMessage(value, max, "字符") || undefined }));
  }

  async function save() {
    if (!saved || !values || submission.busy || refused) return;
    setNotice("");
    const changes = changedFields(values, saved);
    // 只检查改过的字段：以前存下的超长签名没改就不拦（服务器同样只检查提交的字段）。
    const found: Errors = {};
    for (const { key, max } of FIELDS)
      if (changes[key] !== undefined)
        found[key] = limitMessage(changes[key], max, "字符") || undefined;
    setErrors(found);
    const first = FIELDS.find(({ key }) => found[key]);
    if (first) {
      const control = formRef.current?.querySelector<HTMLElement>(`[name="${first.key}"]`);
      control?.scrollIntoView?.({ block: "center" });
      control?.focus({ preventScroll: true });
      return;
    }
    if (Object.keys(changes).length === 0) {
      setValues(saved);
      setNotice("已保存");
      return;
    }
    sent.current = changes;
    settle(await submission.save(() => saveSenderProfile(changes)));
  }

  function settle(outcome: SaveDone<SenderProfile>) {
    if (!outcome.done || !saved) return;
    show(outcome.result ?? { ...saved, ...sent.current });
    setNotice("已保存");
  }

  // 改到一半时应用不自己换页（没存进手机的内容要带回时）；保存成功后 `saved` 是新值，就算没有修改。
  useKeepPage(
    values !== null && saved !== null && Object.keys(changedFields(values, saved)).length > 0,
  );
  const recheck = submission.unknown && !submission.busy;
  const label =
    submission.phase === "saving"
      ? "正在保存"
      : submission.phase === "checking"
        ? "正在确认…"
        : submission.unknown
          ? "重新确认"
          : "保存";

  return (
    <AppPage
      header={
        <BackBar
          href="/me"
          label="我的"
          onNavigate={(event) => {
            if (!refused) return;
            event.preventDefault();
            goLogin();
          }}
        />
      }
      footer={
        loadError ? undefined : (
          <SubmitBar
            label="保存发件人资料"
            refused={
              refused && !submission.busy
                ? { body: SETTINGS_REFUSED, unknown: submission.unknown, onLogin: goLogin }
                : null
            }
          >
            <Button
              size="lg"
              block
              disabled={!values}
              loading={submission.busy}
              onClick={() => void (recheck ? submission.recheck().then(settle) : save())}
            >
              {label}
            </Button>
          </SubmitBar>
        )
      }
      className="grid content-start gap-4"
    >
      <div>
        <h1 className="m-0 text-title font-bold">发件人资料</h1>
        {values ? (
          <p className="m-0 mt-1 text-meta text-muted">
            写英文跟进邮件时用作落款，只用在你自己写的邮件里。
          </p>
        ) : loadError ? null : (
          <p role="status" className="m-0 mt-1 text-meta text-muted">
            正在读取…
          </p>
        )}
      </div>
      <FloatingToast text={notice || null} onHide={() => setNotice("")} />

      {loadError ? (
        // 读取失败时没有“保存”：避免把没读到的内容当成空的存回去（24-15）。
        <Card className="grid justify-items-start gap-3" role="alert">
          <span className="grid size-11 place-items-center rounded-full bg-alert-tint text-alert-ink">
            <AlertIcon />
          </span>
          <h2 className="m-0 text-title font-bold">读取不到发件人资料</h2>
          <p className="m-0 text-meta text-ink-2">{FAILURE_TEXT[loadError]}</p>
          <Button block onClick={() => void load()}>
            重新读取
          </Button>
        </Card>
      ) : !values ? (
        <Card aria-hidden="true" className="grid gap-6">
          {[
            ["h-3.5 w-2/5", "h-5 w-4/5"],
            ["h-3.5 w-2/5", "h-5 w-4/5", "h-5 w-3/5"],
          ].map((lines, index) => (
            <div key={index} className="grid gap-2">
              {lines.map((size, line) => (
                <span
                  key={line}
                  className={`rounded-sm bg-neutral-tint motion-safe:animate-pulse ${size}`}
                />
              ))}
            </div>
          ))}
        </Card>
      ) : (
        <>
          <SaveProblemBanner
            problem={refused && !submission.busy ? null : submission.problem}
            verb="保存"
            keep="你的修改还在这一页。"
          />
          <form
            ref={formRef}
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!recheck) void save();
            }}
          >
            <fieldset
              inert={submission.busy || (submission.unknown && !refused) || undefined}
              aria-busy={submission.busy || undefined}
              className="m-0 grid min-w-0 gap-4 border-0 p-0"
            >
              <Field label="英文姓名" hint="显示在落款的第一行。" error={errors.sender_name}>
                {(control) => (
                  <input
                    name="sender_name"
                    value={values.sender_name}
                    readOnly={refused}
                    placeholder="例如 Wang Xiaoyu"
                    autoComplete="off"
                    className={inputClassName}
                    onChange={(event) => edit("sender_name", 100, event.target.value)}
                    {...control}
                  />
                )}
              </Field>
              <Field
                label="签名"
                hint="写在姓名和公司下面，比如职位、电话、WhatsApp、网站。不用再写姓名和公司，邮件里会自动带上。"
                error={errors.email_signature}
              >
                {(control) => (
                  <textarea
                    name="email_signature"
                    value={values.email_signature}
                    readOnly={refused}
                    rows={4}
                    placeholder={"Sales Manager\n+86 138 0000 0000\nwww.example.com"}
                    className={inputClassName}
                    onChange={(event) => edit("email_signature", 500, event.target.value)}
                    {...control}
                  />
                )}
              </Field>
            </fieldset>
          </form>
        </>
      )}
    </AppPage>
  );
}
