"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { apiRequest } from "@/lib/api-client";
import type { Exhibition } from "@/lib/exhibition-context";
import { SETTINGS_REFUSED } from "@/lib/failure-text";
import { FAILURE_TEXT, failureReason } from "@/lib/team-api";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useReceiptSave } from "@/lib/use-receipt-save";
import { AppPage, BackBar } from "../shell/app-page";
import { useShell } from "../shell/shell-provider";
import { useStillHere } from "../shell/use-still-here";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { SaveProblemBanner } from "../ui/save-problem-banner";
import { SubmitBar } from "../ui/submit-bar";
import { ExhibitionForm, saveExhibition, type ExhibitionValues } from "./exhibition-form";

export const FORM_ID = "exhibition-form";

/** 登录被拒绝时新建展会（和上手引导第 1 步）底部那一句。 */
export const CREATE_REFUSED = "填的内容还在，可以先复制。登录后要重新填写。";

/**
 * 新建展会的提交过程，“我的 › 新建展会”和上手引导第 1 步（EA-21）共用，界面各画各的。
 *
 * 成功后把新展会设为当前展会，再调用 `after`（新建展会页去“记录”，引导进第 2 步）。
 *
 * 保存失败（states.md §7“新建展会和展会设置的保存失败”）：新建不能简单重试，第一次请求可能已经
 * 建好、只是回应没传回来。展会 id 就是提交编号（EA-22）：没有回应、超时或 5xx 时按它查询；
 * 已处理 → 按创建成功处理（读取这个 id 的展会）；没有处理 → “没建成功，请再试一次。”；
 * 查询也失败 → “没能确认是否建成功”，主按钮“重新确认”，表单只读。填的内容一直保留。
 *
 * `label(idle)`：主按钮上的字；平时是 `idle`（“创建展会”或“下一步：试录 10 秒”），保存中、确认中、
 * 结果不明确时两处写法相同。
 */
export function useCreateExhibition(after: () => void) {
  const { upsertExhibition, switchExhibition } = useShell();
  const receipt = useReceiptSave<Exhibition>();
  // 最近一次提交用的编号（= 新展会的 id）：查询确认“已处理”时按它读取建好的展会。
  const lastId = useRef<string | null>(null);

  async function finish(row: Exhibition | undefined) {
    const id = row?.id ?? lastId.current;
    if (!id) return;
    if (row) upsertExhibition(row);
    else {
      const fetched = (await apiRequest(`/exhibitions/${id}`).catch(
        () => null,
      )) as Exhibition | null;
      if (fetched) upsertExhibition(fetched);
    }
    await switchExhibition(id);
    after();
  }

  async function submit(values: ExhibitionValues) {
    if (receipt.busy) return;
    const outcome = await receipt.save((id) => {
      lastId.current = id;
      return saveExhibition(values, id);
    });
    if (outcome.done) await finish(outcome.result);
  }

  async function recheck() {
    const outcome = await receipt.recheck();
    if (outcome.done) await finish(undefined);
  }

  const label = (idle: string) =>
    receipt.phase === "saving"
      ? "正在创建"
      : receipt.phase === "checking"
        ? "正在确认…"
        : receipt.unknown
          ? "重新确认"
          : idle;
  return { receipt, submit, recheck, label };
}

/**
 * 新建展会页。成功后进入“记录”——新建展会通常就是要开始记录。等结果时用户已经去了别的页面就不再跳转
 * （EA-DEVICE-07）；展会照样建好、进清单、设为当前展会。
 */
export function NewExhibition() {
  const router = useRouter();
  const stillHere = useStillHere();
  const { refused, goLogin } = useShell();
  const {
    receipt,
    submit,
    recheck,
    label: labelFor,
  } = useCreateExhibition(() => {
    if (stillHere()) router.push("/record");
  });
  useDocumentTitle("新建展会");

  const label = labelFor("创建展会");
  return (
    <AppPage
      header={
        <BackBar
          href="/me/exhibitions"
          label="我的展会"
          onNavigate={(event) => {
            if (!refused) return;
            event.preventDefault();
            goLogin();
          }}
        />
      }
      footer={
        <SubmitBar
          label="新建展会操作"
          refused={
            refused && !receipt.busy
              ? { body: CREATE_REFUSED, unknown: receipt.unknown, onLogin: goLogin }
              : null
          }
        >
          {receipt.unknown && !receipt.busy ? (
            <Button size="lg" block onClick={() => void recheck()}>
              {label}
            </Button>
          ) : (
            <Button type="submit" form={FORM_ID} size="lg" block loading={receipt.busy}>
              {label}
            </Button>
          )}
        </SubmitBar>
      }
    >
      <h1 className="m-0 mb-4 text-name font-bold">新建展会</h1>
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

/**
 * 修改展会设置（展会设置从旧的展会页移到“我的 › 我的展会”，visual-direction §4.3）。
 * 没有修改权限（can_edit=false）时只读显示，不放操作栏。
 *
 * 保存带 request_id（EA-22）：结果不明确时按编号查询；已处理 → 重新读取展会，按保存成功处理；
 * 没有处理 → “没保存成功，请再试一次。你的修改还在这一页。”；查询也失败 → “重新确认”。
 */
export function EditExhibition({ exhibitionId }: { exhibitionId: string }) {
  const { upsertExhibition, refused, goLogin } = useShell();
  const [exhibition, setExhibition] = useState<Exhibition | null>(null);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const receipt = useReceiptSave<Exhibition>();
  useDocumentTitle(exhibition ? `${exhibition.name} · 展会设置` : "展会设置");

  useEffect(() => {
    let active = true;
    (apiRequest(`/exhibitions/${exhibitionId}`) as Promise<Exhibition>)
      .then((row) => {
        if (active) setExhibition(row);
      })
      .catch((err: unknown) => {
        if (active) setLoadError(FAILURE_TEXT[failureReason(err)]);
      });
    return () => {
      active = false;
    };
  }, [exhibitionId]);

  async function done(row: Exhibition | undefined) {
    const saved =
      row ??
      ((await apiRequest(`/exhibitions/${exhibitionId}`).catch(() => null)) as Exhibition | null);
    if (saved) {
      setExhibition(saved);
      upsertExhibition(saved);
    }
    setNotice("展会设置已保存。");
  }

  async function submit(values: ExhibitionValues) {
    if (receipt.busy) return;
    setNotice("");
    const outcome = await receipt.save((id) => saveExhibition(values, id, exhibitionId));
    if (outcome.done) await done(outcome.result);
  }

  async function recheck() {
    const outcome = await receipt.recheck();
    if (outcome.done) await done(undefined);
  }

  const editable = exhibition?.can_edit !== false;
  const label =
    receipt.phase === "saving"
      ? "正在保存"
      : receipt.phase === "checking"
        ? "正在确认…"
        : receipt.unknown
          ? "重新确认"
          : "保存设置";
  return (
    <AppPage
      header={
        <BackBar
          href="/me/exhibitions"
          label="我的展会"
          onNavigate={(event) => {
            if (!refused) return;
            event.preventDefault();
            goLogin();
          }}
        />
      }
      footer={
        exhibition && editable ? (
          <SubmitBar
            label="展会设置操作"
            refused={
              refused && !receipt.busy
                ? { body: SETTINGS_REFUSED, unknown: receipt.unknown, onLogin: goLogin }
                : null
            }
          >
            {receipt.unknown && !receipt.busy ? (
              <Button size="lg" block onClick={() => void recheck()}>
                {label}
              </Button>
            ) : (
              <Button type="submit" form={FORM_ID} size="lg" block loading={receipt.busy}>
                {label}
              </Button>
            )}
          </SubmitBar>
        ) : null
      }
    >
      <h1 className="m-0 mb-4 text-name font-bold [overflow-wrap:anywhere]">
        {exhibition?.name ?? "展会设置"}
      </h1>
      {/* 读取失败时只显示出错，不同时显示“正在读取…”（EA-20 第 9 条）。 */}
      {loadError ? (
        <Banner tone="alert" title="没有读取到这个展会">
          {loadError}
        </Banner>
      ) : !exhibition ? (
        <p role="status" className="text-meta text-muted">
          正在读取…
        </p>
      ) : (
        <>
          <SaveProblemBanner
            problem={refused && !receipt.busy ? null : receipt.problem}
            verb="保存"
            keep="你的修改还在这一页。"
            className="mb-4"
          />
          {notice && !receipt.problem ? (
            <p
              role="status"
              className="m-0 mb-4 rounded-md bg-booth-tint px-3.5 py-3 text-booth-deep"
            >
              {notice}
            </p>
          ) : null}
          {!editable ? (
            <p className="m-0 mb-4 text-meta text-muted">
              只有展会创建人和团队管理员可以修改设置。
            </p>
          ) : null}
          <ExhibitionForm
            key={exhibition.id}
            formId={FORM_ID}
            exhibition={exhibition}
            disabled={!editable}
            locked={receipt.busy || receipt.unknown}
            refused={refused}
            onSubmit={(values) => void submit(values)}
          />
        </>
      )}
    </AppPage>
  );
}
