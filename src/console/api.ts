import { useEffect, useState } from "react";
import type { AccessContext, Menu } from "../domain/gatewayPermissions";

const messages: Record<string, string> = {
  access_changed: "다른 곳에서 정책을 변경했습니다. 새로고침 후 다시 검토하세요.",
  approval_expired: "이미 처리했거나 만료된 요청입니다. 목록을 새로고침하세요.",
  client_exists: "같은 이름이나 OAuth 클라이언트 ID가 이미 등록되어 있습니다.",
  menu_denied: "이 작업에 필요한 권한이 없습니다. 새로고침하면 현재 권한이 반영됩니다.",
  tool_unavailable: "선택한 도구의 연결 또는 기본 권한을 확인한 다음 다시 시도하세요.",
  policy_limit: "저장할 수 있는 정책 수나 크기를 초과했습니다.",
  invalid_request: "입력한 값과 필수 항목을 확인하세요.",
  inventory_busy: "도구 목록을 확인 중입니다. 잠시 후 다시 시도하세요.",
  access_unavailable: "권한을 확인할 수 없습니다. 잠시 후 다시 시도하세요.",
  "Reserved MCP prefix": "이미 사용 중이거나 예약된 접두사입니다.",
};
export class ResponseError extends Error {
  constructor(
    readonly status: number,
    key: string,
  ) {
    super(
      messages[key] ??
        (status === 403
          ? "이 작업을 수행할 권한이 없습니다."
          : status === 400
            ? "입력값을 확인하세요. 사용할 수 없는 값이 있습니다."
            : "요청을 처리하지 못했습니다. 새로고침 후 결과를 확인하세요."),
    );
  }
}
export async function api<T>(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch("/api/v1/" + path, {
    method,
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    headers: {
      "x-requested-with": "tools-gateway",
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  if (r.status === 401) window.location.replace("/api/v1/auth/login");
  if (r.status === 204) return undefined as T;
  const data = await r.json();
  if (!r.ok) throw new ResponseError(r.status, data.error);
  return data as T;
}
export const explain = (error: unknown) =>
  error instanceof ResponseError
    ? error.message
    : "서버에 연결할 수 없습니다. 다시 시도하기 전에 저장 상태를 확인하세요.";
export function useData<T>(path: string, poll = false) {
  const [data, set] = useState<T>();
  const [error, fail] = useState("");
  const [revision, reload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    set(undefined);
    fail("");
    async function read() {
      try {
        const tools = path === "access/tools";
        const result = await api<T>(path, tools ? "POST" : "GET", tools ? {} : undefined, controller.signal);
        if (!controller.signal.aborted) {
          set(result);
          fail("");
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          set(undefined);
          fail(explain(e));
        }
      } finally {
        if (poll && !controller.signal.aborted) timer = window.setTimeout(read, 5000);
      }
    }
    void read();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [path, revision, poll]);
  return { data, error, reload: () => reload((n) => n + 1) };
}

export interface PageProps {
  actor: AccessContext;
  busy: boolean;
  focus: string;
  selectClient(id: string): void;
  dirty(value: boolean): void;
  go(menu: Menu): void;
  refresh(): void;
  run(operation: () => Promise<void>, success?: string, menu?: Menu): void;
}
