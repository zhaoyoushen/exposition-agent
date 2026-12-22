"use client";

import { useEffect, useState, type FormEvent } from "react";
import { apiRequest } from "@/lib/api-client";
import { Button } from "../ui/button";
import { Field, inputClassName } from "../ui/field";

type Profile = {
  company_background: string;
  product_glossary: string;
  can_edit_team_settings: boolean;
};

/**
 * 公司背景与术语（从旧 workspace.tsx 原样拆出，EA-16 只把它放到“我的”页面上，样式换成令牌）。
 *
 * 仍然读写 /profile 的兼容字段（实际存在团队上，只有管理员能改，ADR 0014 Q5）。
 * 搬到“我的 › 团队”并改用 /team、改成带 ActionBar 的表单页归 EA-20，这里不提前做。
 * 非管理员只读显示，避免提交后才收到“无权修改”。
 */
export function CompanyBackgroundForm() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    (apiRequest("/profile") as Promise<Profile>)
      .then((row) => {
        if (active) setProfile(row);
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : "加载失败。");
      });
    return () => {
      active = false;
    };
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    const data = new FormData(event.currentTarget);
    try {
      setProfile(
        (await apiRequest("/profile", {
          method: "PATCH",
          body: JSON.stringify({
            company_background: data.get("company_background"),
            product_glossary: data.get("product_glossary"),
          }),
        })) as Profile,
      );
      setNotice("公司背景已保存。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败。");
    } finally {
      setBusy(false);
    }
  }

  if (!profile)
    return error ? (
      <p role="alert" className="m-0 text-meta text-alert-ink">
        {error}
      </p>
    ) : (
      <p role="status" className="m-0 text-meta text-muted">
        正在读取…
      </p>
    );
  const editable = profile.can_edit_team_settings;
  return (
    <form onSubmit={save} className="grid gap-4">
      {!editable ? (
        <p className="m-0 text-meta text-muted">全队共用，只有团队管理员可以修改。</p>
      ) : null}
      <fieldset disabled={!editable} className="m-0 grid min-w-0 gap-4 border-0 p-0">
        <Field label="公司介绍">
          <textarea
            name="company_background"
            maxLength={5000}
            rows={4}
            defaultValue={profile.company_background}
            className={inputClassName}
          />
        </Field>
        <Field label="产品与常用术语">
          <textarea
            name="product_glossary"
            maxLength={5000}
            rows={4}
            defaultValue={profile.product_glossary}
            className={inputClassName}
          />
        </Field>
      </fieldset>
      {error ? (
        <p role="alert" className="m-0 text-meta text-alert-ink">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="m-0 rounded-md bg-booth-tint px-3.5 py-3 text-booth-deep">
          {notice}
        </p>
      ) : null}
      {editable ? (
        <Button type="submit" variant="secondary" loading={busy}>
          {busy ? "正在保存" : "保存公司背景"}
        </Button>
      ) : null}
    </form>
  );
}
