"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { apiRequest } from "@/lib/api-client";
import type { Exhibition } from "@/lib/exhibition-context";
import { AppPage, BackBar } from "../shell/app-page";
import { useShell } from "../shell/shell-provider";
import { ActionBar } from "../ui/action-bar";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { ExhibitionForm, saveExhibition, type ExhibitionValues } from "./exhibition-form";

const FORM_ID = "exhibition-form";

/**
 * 新建展会。成功后把它设为当前展会并进入“记录”——新建展会通常就是要开始记录。
 * 失败语义：保存失败时留在本页、保留已填内容，顶部横幅显示原因。
 */
export function NewExhibition() {
  const router = useRouter();
  const { upsertExhibition, switchExhibition } = useShell();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(values: ExhibitionValues) {
    setBusy(true);
    setError("");
    try {
      const row = await saveExhibition(values);
      upsertExhibition(row);
      await switchExhibition(row.id);
      router.push("/record");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败。");
      setBusy(false);
    }
  }

  return (
    <AppPage
      header={<BackBar href="/me/exhibitions" label="我的展会" title="新建展会" />}
      footer={
        <ActionBar label="新建展会操作">
          <Button type="submit" form={FORM_ID} size="lg" block loading={busy}>
            {busy ? "正在创建" : "创建展会"}
          </Button>
        </ActionBar>
      }
    >
      <h1 className="sr-only">新建展会</h1>
      {error ? (
        <Banner tone="alert" title="没有创建成功" className="mb-4">
          {error}
        </Banner>
      ) : null}
      <ExhibitionForm formId={FORM_ID} onSubmit={(values) => void submit(values)} />
    </AppPage>
  );
}

/**
 * 修改展会设置（展会设置从旧的展会页移到“我的 › 我的展会”，visual-direction §4.3）。
 * 没有修改权限（can_edit=false）时只读显示，不放操作栏。
 */
export function EditExhibition({ exhibitionId }: { exhibitionId: string }) {
  const { upsertExhibition } = useShell();
  const [exhibition, setExhibition] = useState<Exhibition | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let active = true;
    (apiRequest(`/exhibitions/${exhibitionId}`) as Promise<Exhibition>)
      .then((row) => {
        if (active) setExhibition(row);
      })
      .catch((err: unknown) => {
        if (active) setLoadError(err instanceof Error ? err.message : "加载失败。");
      });
    return () => {
      active = false;
    };
  }, [exhibitionId]);

  async function submit(values: ExhibitionValues) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const row = await saveExhibition(values, exhibitionId);
      setExhibition(row);
      upsertExhibition(row);
      setNotice("展会设置已保存。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败。");
    } finally {
      setBusy(false);
    }
  }

  const editable = exhibition?.can_edit !== false;
  return (
    <AppPage
      header={<BackBar href="/me/exhibitions" label="我的展会" title="展会设置" />}
      footer={
        exhibition && editable ? (
          <ActionBar label="展会设置操作">
            <Button type="submit" form={FORM_ID} size="lg" block loading={busy}>
              {busy ? "正在保存" : "保存设置"}
            </Button>
          </ActionBar>
        ) : null
      }
    >
      <h1 className="m-0 mb-4 text-name font-bold [overflow-wrap:anywhere]">
        {exhibition?.name ?? "展会设置"}
      </h1>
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
          {error ? (
            <Banner tone="alert" title="没有保存成功" className="mb-4">
              {error}
            </Banner>
          ) : null}
          {notice ? (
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
            onSubmit={(values) => void submit(values)}
          />
        </>
      )}
    </AppPage>
  );
}
