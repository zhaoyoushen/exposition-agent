"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AppPage } from "./app-page";
import { buttonClassName } from "../ui/button";
import { EmptyState } from "../ui/empty-state";
import { useShell } from "./shell-provider";

/**
 * 旧的 /exhibitions/[id] 链接：等外壳读完数据，把该展会设为当前展会（写回服务器），再替换成新地址。
 * 用 replace 而不是 push：返回键不会再回到这个只做跳转的地址。
 * 展会不存在或无权访问时不跳转，说明原因并给出“我的展会”入口。
 */
export function LegacyExhibitionRedirect({
  exhibitionId,
  to,
}: {
  exhibitionId: string;
  to: "/leads" | "/record";
}) {
  const router = useRouter();
  const { status, switchExhibition } = useShell();
  const [failed, setFailed] = useState(false);
  const started = useRef(false);

  useEffect(() => {
    if (status !== "ready" || started.current) return;
    started.current = true;
    void switchExhibition(exhibitionId).then((ok) => {
      if (ok) router.replace(to);
      else setFailed(true);
    });
  }, [status, exhibitionId, switchExhibition, router, to]);

  return (
    <AppPage>
      {failed || status === "error" ? (
        <div role="alert">
          <EmptyState
            title="打不开这个展会"
            description="它可能不属于你的团队，或者网络暂时不通。"
            action={
              <Link href="/me/exhibitions" className={buttonClassName()}>
                查看我的展会
              </Link>
            }
          />
        </div>
      ) : (
        <p role="status" className="m-0 py-10 text-center text-meta text-muted">
          正在打开展会…
        </p>
      )}
    </AppPage>
  );
}
