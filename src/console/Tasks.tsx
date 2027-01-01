import { useState } from "react";
import { HStack, VStack } from "@astryxdesign/core/Layout";
import { Text, Heading } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { Switch } from "@astryxdesign/core/Switch";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { List, ListItem } from "@astryxdesign/core/List";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Banner } from "@astryxdesign/core/Banner";
import type { ElicitationSettings } from "../application/elicitationSettings";
import type { TaskSummary } from "../domain/tasks";
import { can, labels } from "../domain/gatewayPermissions";
import { api, ResponseError, useData, type PageProps } from "./api";
import { McpConnection, support, useScans, type Connection, type Support } from "./mcp";
import { Detail, Loading, PageFrame, Pick, opt } from "./parts";

type Server = Pick<
  Awaited<ReturnType<ElicitationSettings["save"]>>,
  "id" | "prefix" | "personal" | "tasks" | "version" | "changed"
>;
type Row = Pick<TaskSummary, "id" | "tool" | "status" | "progress"> & { created: string; checked: string };
const settingsRequest = { action: "taskSettings" };
const historyRequest = { action: "taskHistory" };
const statuses = {
  working: "처리 중",
  input_required: "입력 대기",
  completed: "처리 완료",
  cancelled: "취소됨",
  failed: "실패",
};
const names = new Map([
  ["knowledge.commit_new_knowledge", "지식 저장"],
  ["knowledge.review_learning_knowledge_candidate", "학습 후보 검토"],
  ["knowledge.prepare_learning_session", "학습 세션 준비"],
]);
const active = (row: Row) => row.status === "working" || row.status === "input_required";
const time = (value: string) =>
  new Date(value).toLocaleString("ko-KR", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

export function Tasks({ actor, busy, run }: PageProps) {
  const writable = can(actor.grants, "tasks", "U");
  const history = useData<{ history: Row[] }>("catalog", false, historyRequest);
  const settings = useData<{ servers: Server[]; mcp: Connection }>("catalog", false, settingsRequest);
  const servers = settings.data?.servers;
  const { results } = useScans<{ support: Support }>(servers, "probeTasks");
  const [overrides, set] = useState(new Map<string, Server>());
  const [filter, choose] = useState("all");
  const [cancel, askCancel] = useState<Row>();
  const [disable, askDisable] = useState<Server>();
  const [required, requireLogin] = useState(false);
  const [message, notify] = useState("");
  const login = required || [...results.values()].some((r) => r.data?.support === "login");
  const mode = settings.data?.mcp;
  const rows = history.data?.history.filter(
    (row) =>
      filter === "all" ||
      filter === row.status ||
      (filter === "active" && active(row)) ||
      (filter === "ended" && !active(row)),
  );
  function save(server: Server) {
    if (!writable) return;
    askDisable(undefined);
    run(async () => {
      notify("");
      const { id, version } = server;
      const result = await api<{ enabled: boolean; version: string }>("catalog", "POST", {
        action: "saveTasks",
        id,
        version,
        enabled: !server.tasks,
      });
      set(
        new Map(overrides).set(id, { ...server, version: result.version, tasks: result.enabled, changed: false }),
      );
      notify(server.prefix + " 서버의 작업 설정을 저장했습니다.");
    });
  }
  function control(row: Row, stop = false) {
    if (!writable) return;
    askCancel(undefined);
    run(async () => {
      notify("");
      const command = (operation: string) =>
        api("catalog", "POST", { action: "taskControl", operation, id: row.id });
      try {
        if (stop) {
          await command("cancel");
          notify("취소를 요청했습니다. 처리 중인 작업은 잠시 후 상태를 다시 확인하세요.");
        }
        await command("refresh");
      } catch (error) {
        if (error instanceof ResponseError && error.key === "mcp_required") requireLogin(true);
        throw error;
      } finally {
        history.reload();
      }
    });
  }
  return (
    <PageFrame
      title={labels.tasks}
      subtitle={
        writable
          ? "내 작업의 진행 상태를 확인하고 서버별로 비동기 작업을 허용합니다."
          : "읽기 전용입니다. 내 작업과 서버별 비동기 작업 설정을 조회할 수 있습니다."
      }
      toolbar={
        <VStack gap={2}>
          <HStack gap={2} hAlign="between" wrap="wrap" vAlign="center">
            <HStack gap={2} wrap="wrap" vAlign="center">
              <Pick
                label="작업 상태 필터"
                hidden
                width={145}
                value={filter}
                change={choose}
                options={opt({ all: "전체 상태", active: "진행 중", input_required: "입력 대기", ended: "종료" })}
              />
              <Button label="목록 새로고침" variant="ghost" isDisabled={busy} onClick={history.reload} />
            </HStack>
            {mode && (
              <McpConnection
                mode={login && mode !== "disabled" ? "disconnected" : mode}
                destination="/tasks"
                run={run}
                busy={busy}
              />
            )}
          </HStack>
          {login && (
            <Banner
              status="info"
              title={
                mode === "disabled"
                  ? "관리자에게 웹 콘솔용 MCP 인증 설정을 요청하세요."
                  : "공용 서버의 작업을 확인하려면 현재 계정으로 MCP를 연결하세요."
              }
            />
          )}
          {message && (
            <Banner
              status="success"
              title={message}
              isDismissable
              dismissLabel="닫기"
              onDismiss={() => notify("")}
            />
          )}
        </VStack>
      }
    >
      <VStack padding={4} gap={2}>
        <Heading level={2}>내 작업</Heading>
        <Detail>
          최근 24시간 이내의 만료되지 않은 작업을 최대 100개까지 표시합니다. 결과와 확인 요청은 작업을 시작한 MCP
          클라이언트에서 열 수 있습니다.
        </Detail>
      </VStack>
      {!rows ? (
        <Loading {...history} />
      ) : !rows.length ? (
        <EmptyState
          title={history.data?.history.length ? "해당 상태의 작업이 없습니다." : "아직 표시할 작업이 없습니다."}
        />
      ) : (
        <List hasDividers>
          {rows.map((row) => (
            <ListItem
              key={row.id}
              label={
                <VStack gap={2}>
                  <HStack hAlign="between" wrap="wrap" vAlign="center" gap={2}>
                    <Text weight="semibold" wordBreak="break-word">
                      {names.get(row.tool) ?? row.tool}
                    </Text>
                    <Text color={active(row) ? "accent" : "secondary"} weight="medium">
                      {statuses[row.status]}
                      {row.progress != null && " " + row.progress + "%"}
                    </Text>
                  </HStack>
                  {names.has(row.tool) && <Detail>{row.tool}</Detail>}
                  <HStack wrap="wrap" gap={2} hAlign="between" vAlign="center">
                    <Detail>
                      시작 {time(row.created)} · 마지막 확인 {time(row.checked)} · {row.id.slice(0, 8)}
                    </Detail>
                    {writable && active(row) && (
                      <HStack gap={2}>
                        <Button label="상태 확인" isDisabled={busy} onClick={() => control(row)} />
                        <Button label="취소" variant="ghost" isDisabled={busy} onClick={() => askCancel(row)} />
                      </HStack>
                    )}
                  </HStack>
                </VStack>
              }
            />
          ))}
        </List>
      )}
      {!servers ? (
        <Loading {...settings} />
      ) : (
        servers.length > 0 && (
          <>
            <VStack padding={4} gap={2}>
              <HStack vAlign="center" hAlign="between" wrap="wrap" gap={2}>
                <Heading level={2}>서버별 Tasks 허용</Heading>
                <Button
                  label="지원 여부 다시 탐색"
                  variant="ghost"
                  isDisabled={busy || results.size < servers.length}
                  onClick={() => {
                    set(new Map());
                    notify("");
                    settings.reload();
                  }}
                />
              </HStack>
              <Detail>
                허용한 서버가 요청마다 비동기 실행 여부를 결정합니다. 허용을 끄면 기존 작업의 조회와 취소도
                차단됩니다.
              </Detail>
            </VStack>
            <List hasDividers>
              {servers.map((initial) => {
                const server = overrides.get(initial.id) ?? initial;
                const result = results.get(server.id);
                return (
                  <ListItem
                    key={server.id}
                    label={
                      <VStack gap={2}>
                        <Text weight="semibold" wordBreak="break-word">
                          {server.prefix}
                        </Text>
                        <Detail>
                          {server.personal ? "개인 서버" : "공용 서버"} ·{" "}
                          {!result ? "확인 중…" : result.data ? support[result.data.support] : "다시 확인 필요"}
                        </Detail>
                        {server.changed && <Detail>서버 정보가 바뀌어 허용을 해제했습니다.</Detail>}
                      </VStack>
                    }
                    endContent={
                      <HStack gap={2} vAlign="center">
                        <Detail>{server.tasks ? "허용 중" : "사용 안 함"}</Detail>
                        {writable && (
                          <Switch
                            label={server.prefix + " Tasks 허용"}
                            isLabelHidden
                            value={server.tasks}
                            isDisabled={busy}
                            onChange={(enabled) => (enabled ? save(server) : askDisable(server))}
                          />
                        )}
                      </HStack>
                    }
                  />
                );
              })}
            </List>
          </>
        )
      )}
      <AlertDialog
        isOpen={!!cancel}
        title="이 작업을 취소할까요?"
        description={(cancel?.tool ?? "") + " · 이미 반영된 변경은 유지됩니다."}
        actionLabel="작업 취소"
        cancelLabel="돌아가기"
        onOpenChange={(open) => {
          if (!open) askCancel(undefined);
        }}
        onAction={() => {
          if (cancel) control(cancel, true);
        }}
      />
      <AlertDialog
        isOpen={!!disable}
        title="Tasks 사용을 끌까요?"
        description={(disable?.prefix ?? "") + " 서버에서 진행 중인 작업도 조회하거나 취소할 수 없게 됩니다."}
        actionLabel="사용 끄기"
        cancelLabel="돌아가기"
        onOpenChange={(open) => {
          if (!open) askDisable(undefined);
        }}
        onAction={() => {
          if (disable) save(disable);
        }}
      />
    </PageFrame>
  );
}
