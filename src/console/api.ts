import { useEffect, useState } from "react";
import type { AccessContext, Menu } from "../domain/gatewayPermissions";
import { loginUrl, type ConsoleRoute, type ConsoleSelection } from "../domain/consoleRoutes";

const messages: Record<string, string> = {
  access_changed: "다른 곳에서 정책을 변경했습니다. 새로고침 후 다시 검토하세요.",
  setup_required: "클라이언트에서 초안에 앱을 추가하고 도구 권한을 설정한 뒤 활성화하세요.",
  setup_changed: "다른 화면에서 초안을 수정했습니다. 새로고침 후 최신 초안을 다시 검토하세요.",
  setup_active: "이미 클라이언트별 권한이 활성화되었습니다. 새로고침해 현재 권한을 확인하세요.",
  setup_catalog_changed:
    "도구 연결이나 기본 권한이 바뀌었습니다. 최신 목록에서 대상 서버와 도구를 다시 확인하세요.",
  setup_seen_changed: "검토 후 새 앱이 연결되었습니다. 차단되는 앱 목록을 다시 확인하세요.",
  approval_expired: "이미 처리했거나 만료된 요청입니다. 목록을 새로고침하세요.",
  client_exists: "같은 이름이나 OAuth 클라이언트 ID가 이미 등록되어 있습니다.",
  menu_denied: "이 작업에 필요한 권한이 없습니다. 새로고침하면 현재 권한이 반영됩니다.",
  tool_unavailable: "선택한 도구의 연결 또는 기본 권한을 확인한 다음 다시 시도하세요.",
  policy_limit: "저장할 수 있는 정책 수나 크기를 초과했습니다.",
  invalid_request: "입력한 값과 필수 항목을 확인하세요.",
  inventory_busy: "도구 목록을 확인 중입니다. 잠시 후 다시 시도하세요.",
  access_unavailable: "권한을 확인할 수 없습니다. 잠시 후 다시 시도하세요.",
  managed_account: "이 계정의 설정은 조직 정책에서 관리합니다.",
  unknown_server: "서버가 삭제되었거나 관리 권한이 없습니다. 목록을 새로고침하세요.",
  version_conflict: "다른 곳에서 설정이 변경됐습니다. 변경을 되돌리고 최신 설정을 확인하세요.",
  catalog_changed: "서버의 항목이 바뀌었습니다. 변경을 되돌리고 다시 탐색하세요.",
  scan_busy: "다른 탐색이 진행 중입니다. 잠시 후 다시 시도하세요.",
  selection_limit:
    "서버별로 종류당 128개까지 공개할 수 있습니다. 공용과 개인은 각각 최대 16개 서버, 총 256개 항목까지 지원합니다.",
  invalid_selection: "공개 이름이 겹치는 항목이 있습니다. 선택을 확인하세요.",
  invalid_domain: "허용할 도메인을 확인하세요. 경로, IP 주소, 와일드카드는 사용할 수 없습니다.",
  task_unavailable: "작업이 만료됐거나 현재 권한으로 접근할 수 없습니다.",
  mcp_required: "MCP를 연결한 뒤 다시 시도하세요.",
  mcp_busy: "MCP 연결을 처리하고 있습니다. 잠시 후 다시 시도하세요.",
  organization_access_denied: "이 조직을 조회할 권한이 없습니다.",
  "Reserved MCP prefix": "이미 사용 중이거나 예약된 접두사입니다.",
};
export class ResponseError extends Error {
  constructor(
    readonly status: number,
    readonly key: string,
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
  if (r.status === 401) window.location.replace(loginUrl(location.pathname + location.search));
  if (r.status === 204) return undefined as T;
  const data = await r.json();
  if (!r.ok) throw new ResponseError(r.status, data.error);
  return data as T;
}
export const explain = (error: unknown) =>
  error instanceof ResponseError
    ? error.message
    : "서버에 연결할 수 없습니다. 다시 시도하기 전에 저장 상태를 확인하세요.";
export function useData<T>(path: string, poll = false, body?: object) {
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
        const result = await api<T>(path, body ? "POST" : "GET", body, controller.signal);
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
  }, [path, revision, poll, body]);
  return { data, error, reload: () => reload((n) => n + 1) };
}

export interface PageProps {
  actor: AccessContext;
  busy: boolean;
  selection: ConsoleSelection;
  dirty(value: boolean): void;
  go(menu: Menu, selection?: ConsoleSelection): void;
  refresh(): void;
  run(operation: () => Promise<void | ConsoleRoute>, success?: string): void;
}
