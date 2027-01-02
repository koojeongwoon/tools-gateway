import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { LinkIcon } from "@heroicons/react/24/outline";
import type { ToolView } from "../domain/gatewayPermissions";
import { api, explain, type PageProps } from "./api";

export type Connection = ToolView["connection"];
export const support = {
  ok: "지원",
  unsupported: "미지원",
  unavailable: "응답 확인 실패",
  limit: "탐색 한도 초과",
  login: "MCP 연결 필요",
  denied: "위임 권한 확인 필요",
  busy: "연결 처리 중",
};
export type Support = keyof typeof support;

type Scan<T> = { data: T; error?: never } | { error: string; data?: never };

// The upstream probes are rate limited per account. Only request metadata, one server at a time.
export function useScans<T>(
  servers: { id: string }[] | undefined,
  action: "inspect" | "probeTasks",
  first?: string,
) {
  const [results, set] = useState(new Map<string, Scan<T>>());
  function put(id: string, result: Scan<T>) {
    set((previous) => new Map(previous).set(id, result));
  }
  useEffect(() => {
    set(new Map());
    if (!servers) return;
    const order = [...servers].sort((a, b) => Number(b.id === first) - Number(a.id === first));
    const controller = new AbortController();
    const { signal } = controller;
    async function scan() {
      for (const { id } of order) {
        try {
          const data = await api<T>("catalog", "POST", { action, id }, signal);
          if (signal.aborted) return;
          put(id, { data });
        } catch (error) {
          if (signal.aborted) return;
          put(id, { error: explain(error) });
        }
      }
    }
    void scan();
    return () => controller.abort();
  }, [servers, action, first]);
  return { results, put };
}

export function McpConnection({
  mode,
  destination,
  selection,
  run,
  busy,
}: Pick<PageProps, "run" | "busy"> & {
  mode: Connection;
  destination: "/tools" | "/catalog" | "/tasks";
  selection?: { server?: string; client?: string };
}) {
  const [disconnect, confirm] = useState(false);
  if (mode === "disabled") return null;
  if (mode === "disconnected")
    return (
      <Button
        label="MCP 연결"
        isDisabled={busy}
        icon={<Icon icon={LinkIcon} />}
        onClick={() =>
          run(async () => {
            const result = await api<{ authorizationUrl: string }>("catalog", "POST", {
              action: "connectMcp",
              destination,
              selection,
            });
            location.assign(result.authorizationUrl);
          })
        }
      />
    );
  return (
    <>
      <Button variant="ghost" size="sm" label="웹 MCP 연결 해제" isDisabled={busy} onClick={() => confirm(true)} />
      <AlertDialog
        isOpen={disconnect}
        onOpenChange={confirm}
        title="웹 콘솔의 MCP 연결을 해제할까요?"
        description="이 세션에서 위임 서버의 도구와 공개 설정을 확인하려면 다시 연결해야 합니다. 웹 로그인과 클라이언트의 도구 권한은 유지됩니다."
        actionLabel="연결 해제"
        cancelLabel="취소"
        onAction={() =>
          run(async () => {
            await api("catalog", "POST", { action: "disconnectMcp" });
          }, "웹 콘솔의 MCP 연결을 해제했습니다.")
        }
      />
    </>
  );
}
