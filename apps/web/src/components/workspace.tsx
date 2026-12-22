"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "./auth-provider";
import { getSupabase } from "@/lib/supabase";
import { apiRequest } from "@/lib/api-client";
import { LeadList } from "./lead-list";
import { ExhibitionConversation } from "./exhibition-conversation";

type Exhibition = {
  id: string;
  name: string;
  timezone: string;
  start_date: string | null;
  end_date: string | null;
  default_owner_name: string | null;
};
type Profile = {
  company_background: string;
  product_glossary: string;
  last_exhibition_id: string | null;
};

/** M1 工作区。数据来自真实 API，没有用 localStorage 伪装数据库。 */
export function Workspace({
  exhibitionId,
  section = "leads",
}: {
  exhibitionId?: string;
  section?: "leads" | "notes";
}) {
  const router = useRouter();
  const { session, loading, error: authError } = useAuth();
  const [items, setItems] = useState<Exhibition[]>([]);
  const [current, setCurrent] = useState<Exhibition | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadedFor, setLoadedFor] = useState("");
  const generation = useRef(0);
  const signingOut = useRef(false);
  const userId = session?.user.id;
  const ready = loadedFor === `${userId}:${exhibitionId}`;

  const load = useCallback(async () => {
    const ticket = ++generation.current;
    try {
      const savedProfile = (await apiRequest("/profile")) as Profile;
      if (exhibitionId) {
        const row = (await apiRequest(`/exhibitions/${exhibitionId}`)) as Exhibition;
        if (ticket !== generation.current) return;
        await apiRequest("/profile", {
          method: "PATCH",
          body: JSON.stringify({ last_exhibition_id: row.id }),
        });
        if (ticket !== generation.current) return;
        setCurrent(row);
      } else {
        const result = (await apiRequest("/exhibitions")) as {
          items: Exhibition[];
          next_offset: number | null;
        };
        if (ticket !== generation.current) return;
        setItems(result.items);
        setNextOffset(result.next_offset);
      }
      setProfile(savedProfile);
      setError("");
      setLoadedFor(`${userId}:${exhibitionId}`);
    } catch (err) {
      if (ticket === generation.current)
        setError(err instanceof Error ? err.message : "加载失败。");
    }
  }, [exhibitionId, userId]);

  useEffect(() => {
    if (!loading && !session && !authError && !signingOut.current)
      router.replace(
        `/login?next=${encodeURIComponent(exhibitionId ? `/exhibitions/${exhibitionId}${section === "notes" ? "/notes" : ""}` : "/exhibitions")}`,
      );
    // load 在 await 网络请求后才更新状态；这是同步外部数据，且清理函数防止旧响应回写。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (userId) void load();
    // 退出或切换账号后，忽略上一个账号仍在路上的响应。
    return () => {
      generation.current += 1;
    };
  }, [userId, loading, session, authError, exhibitionId, section, router, load]);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    const data = new FormData(event.currentTarget);
    try {
      const values = Object.fromEntries(
        ["name", "timezone", "start_date", "end_date", "default_owner_name"].map((key) => [
          key,
          data.get(key) || null,
        ]),
      );
      // 提交编号（EA-22）：新建时是展会 id，修改时是 request_id。结果不明确时按编号查询的
      // 交互（src/lib/submission.ts）在 EA-20 接入；这里每次保存用一个新编号。
      const submissionId = crypto.randomUUID();
      const row = (await apiRequest(current ? `/exhibitions/${current.id}` : "/exhibitions", {
        method: current ? "PATCH" : "POST",
        body: JSON.stringify(
          current ? { ...values, request_id: submissionId } : { ...values, id: submissionId },
        ),
      })) as Exhibition;
      if (current) {
        setCurrent(row);
        setNotice("展会设置已保存。");
      } else router.push(`/exhibitions/${row.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败。");
    } finally {
      setBusy(false);
    }
  }

  async function saveProfile(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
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

  async function signOut() {
    signingOut.current = true;
    const { error } = await getSupabase().auth.signOut({ scope: "local" });
    if (error) {
      signingOut.current = false;
      setError("退出失败，请重试。");
      return;
    }
    setItems([]);
    setProfile(null);
    setCurrent(null);
    router.replace("/login");
  }

  async function more() {
    if (nextOffset === null) return;
    setBusy(true);
    try {
      const data = (await apiRequest(`/exhibitions?offset=${nextOffset}`)) as {
        items: Exhibition[];
        next_offset: number | null;
      };
      setItems((old) => [...old, ...data.items]);
      setNextOffset(data.next_offset);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载失败。");
    } finally {
      setBusy(false);
    }
  }

  if (loading)
    return (
      <main className="diagnostic-main">
        <p role="status">正在恢复登录状态…</p>
      </main>
    );
  if (!session)
    return (
      <main className="diagnostic-main">
        <p role="alert">{authError || "正在前往登录页面…"}</p>
      </main>
    );
  return (
    <main className={current ? "diagnostic-main exhibition-workspace" : "diagnostic-main"}>
      <div className="workspace-top">
        <Link href="/exhibitions">我的展会</Link>
        <Link href="/team">团队成员</Link>
        <span>{session.user.email}</span>
        <button className="text-button" onClick={signOut}>
          退出登录
        </button>
      </div>
      <p className="eyebrow">你的展会工作区</p>
      <h1 className="workspace-title">
        {current?.name || (exhibitionId ? "展会详情" : "从一场展会开始。")}
      </h1>
      {error && (
        <p role="alert" className="error-message">
          {error}{" "}
          <button className="text-button" onClick={load}>
            重新加载
          </button>
        </p>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      {ready && current && (
        <nav className="workspace-nav" aria-label="展会功能">
          <Link
            href={`/exhibitions/${current.id}`}
            aria-current={section === "leads" ? "page" : undefined}
          >
            客户记录
          </Link>
          <Link
            href={`/exhibitions/${current.id}/notes`}
            aria-current={section === "notes" ? "page" : undefined}
          >
            展会随手记
          </Link>
        </nav>
      )}
      {!ready ? (
        <p>正在加载工作区…</p>
      ) : (
        <div className="diagnostic-grid">
          <section className="panel">
            <h2>{current ? "展会设置" : "新建展会"}</h2>
            <form className="form-stack" onSubmit={save} key={current?.id || "new"}>
              <label>
                展会名称
                <input
                  name="name"
                  required
                  maxLength={120}
                  defaultValue={current?.name}
                  placeholder="例如：巴黎秋季采购展"
                />
              </label>
              <div className="form-row">
                <label>
                  开始日期
                  <input name="start_date" type="date" defaultValue={current?.start_date || ""} />
                </label>
                <label>
                  结束日期
                  <input name="end_date" type="date" defaultValue={current?.end_date || ""} />
                </label>
              </div>
              <label>
                展会时区
                <input
                  name="timezone"
                  list="timezones"
                  required
                  defaultValue={
                    current?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone
                  }
                />
                <datalist id="timezones">
                  <option value="Europe/Paris" />
                  <option value="Asia/Shanghai" />
                  <option value="Europe/London" />
                  <option value="America/New_York" />
                </datalist>
              </label>
              <label>
                默认负责人
                <input
                  name="default_owner_name"
                  maxLength={120}
                  defaultValue={current?.default_owner_name || ""}
                />
              </label>
              <button className="button primary" disabled={busy}>
                {busy ? "保存中…" : current ? "保存设置" : "创建展会"}
              </button>
            </form>
          </section>
          <aside className="panel">
            <h2>{current ? "公司背景" : "已有展会"}</h2>
            {current && profile ? (
              <form className="form-stack" onSubmit={saveProfile}>
                <label>
                  公司介绍
                  <textarea
                    name="company_background"
                    maxLength={5000}
                    defaultValue={profile.company_background}
                  />
                </label>
                <label>
                  产品与常用术语
                  <textarea
                    name="product_glossary"
                    maxLength={5000}
                    defaultValue={profile.product_glossary}
                  />
                </label>
                <button className="button primary" disabled={busy}>
                  保存公司背景
                </button>
              </form>
            ) : (
              <>
                {profile?.last_exhibition_id && (
                  <Link
                    className="notice recent-link"
                    href={`/exhibitions/${profile.last_exhibition_id}`}
                  >
                    继续上次的展会 →
                  </Link>
                )}
                {!items.length && <p className="fine-print">还没有展会，创建一个即可开始。</p>}
                <ul className="exhibition-list">
                  {items.map((item) => (
                    <li key={item.id}>
                      <Link href={`/exhibitions/${item.id}`}>
                        <strong>{item.name}</strong>
                        <span>
                          {item.start_date || "日期待定"} · {item.timezone}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
                {nextOffset !== null && (
                  <button className="text-button" disabled={busy} onClick={more}>
                    加载更多
                  </button>
                )}
              </>
            )}
          </aside>
        </div>
      )}
      {ready && current && section === "leads" && (
        <LeadList key={`${userId}:${current.id}`} exhibitionId={current.id} />
      )}
      {ready && current && section === "notes" && (
        <ExhibitionConversation key={`public:${userId}:${current.id}`} exhibitionId={current.id} />
      )}
    </main>
  );
}
