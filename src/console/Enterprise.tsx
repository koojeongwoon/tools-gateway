import { useEffect, useState, type KeyboardEvent } from "react";
import { HStack, VStack } from "@astryxdesign/core/Layout";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { List, ListItem } from "@astryxdesign/core/List";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { labels } from "../domain/gatewayPermissions";
import { api, explain, ResponseError } from "./api";
import { Detail, PageFrame } from "./parts";

interface Report {
  device: string;
  subject: string;
  freshness: string;
  connection: string;
  execution: string;
  observed_at: string;
  received_at: string;
  policy?: { state: string; revision: number } | null;
}
interface Policy {
  organization: string;
  revision: number;
  tools: { name: string; requires: string; state?: string }[];
  events: {
    event_id: string;
    user_id: string;
    tool_name: string;
    created_at: string;
    revision: string;
    status: string;
    reason: string;
  }[];
}
type Overview =
  | { view: "personal"; administration: boolean }
  | (Policy & { view: "employee"; administration: boolean })
  | (Policy & { view: "organization"; assigned_users: number; reports: { truncated: boolean; devices: Report[] } });
const reasons = new Map([
  ["device_proof_unavailable", "기기 증명 미지원"],
  ["permission_denied", "권한 없음"],
  ["authorization_changed", "호출 직전 인가 실패"],
  ["upstream_unavailable", "위임 또는 연결 실패"],
  ["check_on_call", "호출 시 확인"],
  ["SUCCESS", "도구 응답 성공"],
  ["FORBIDDEN", "차단"],
  ["SECURITY_VIOLATION", "보안 검사 차단"],
  ["ERROR", "오류"],
]);
const time = (value: string) => new Date(value).toLocaleString("ko-KR");

function deviceState(d: Report) {
  if (d.freshness !== "fresh") return "보고 지연";
  if (d.connection !== "connected") return "연결 미확인";
  if (d.policy?.state === "expired") return "정책 만료";
  if (d.execution === "blocked") return "실행 차단";
  return d.policy?.state === "valid" && d.execution === "preflight_passed" ? "사전 검사 통과" : "미확인";
}

function Section({ title, note }: { title: string; note: string }) {
  return (
    <VStack gap={2} padding={4}>
      <Heading level={2}>{title}</Heading>
      <Detail>{note}</Detail>
    </VStack>
  );
}
function Entry({ title, note, status }: { title: string; note: string; status: string }) {
  return (
    <ListItem
      label={
        <VStack gap={2}>
          <HStack wrap="wrap" gap={2} hAlign="between" vAlign="center">
            <Text weight="semibold" wordBreak="break-word">
              {title}
            </Text>
            <Text weight="medium">{status}</Text>
          </HStack>
          <Detail>{note}</Detail>
        </VStack>
      }
    />
  );
}

export function Enterprise() {
  const [organization, changeOrg] = useState("");
  const [event, changeEvent] = useState("");
  const [admin, allowOrg] = useState(false);
  const [query, send] = useState<{ organization?: string; event?: string } | null>({});
  const [data, show] = useState<Overview>();
  const [error, fail] = useState("");
  const [checked, stamp] = useState("");
  const small = useMediaQuery("(max-width: 34em)");
  const busy = !!query && !data && !error;
  function clear() {
    send(null);
    show(undefined);
    fail("");
  }
  function search(reset = false) {
    clear();
    if (reset) {
      changeOrg("");
      changeEvent("");
      send({});
    } else send({ organization: (admin && organization.trim()) || undefined, event: event.trim() || undefined });
  }
  function submit(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && !busy) search();
  }
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    const { signal } = controller;
    api<Overview>("enterprise/overview", "POST", query, signal)
      .then((result) => {
        if (signal.aborted) return;
        if (result.view !== "organization") allowOrg(result.administration);
        show(result);
        stamp(new Date().toLocaleString("ko-KR"));
      })
      .catch((error) => {
        if (!signal.aborted)
          fail(
            error instanceof ResponseError && error.status === 400
              ? "조직 ID와 사건 ID 형식을 확인하세요."
              : explain(error),
          );
      });
    return () => controller.abort();
  }, [query]);
  useEffect(() => {
    window.addEventListener("pagehide", clear);
    return () => window.removeEventListener("pagehide", clear);
  }, []);
  return (
    <PageFrame
      title={labels.enterprise}
      subtitle="도구를 호출할 때마다 권한을 확인합니다. 기기 증명이 필요한 도구는 현재 사용할 수 없습니다."
      toolbar={
        <VStack gap={3}>
          <HStack vAlign="end" wrap="wrap" gap={2}>
            {admin && (
              <TextInput
                label="관리할 조직 ID"
                value={organization}
                width={small ? "100%" : 222}
                autoComplete="off"
                placeholder="비워 두면 내 이력만 조회"
                onKeyDown={submit}
                onChange={(value) => {
                  changeOrg(value);
                  changeEvent("");
                  clear();
                }}
              />
            )}
            <TextInput
              label="사건 ID"
              value={event}
              width={small ? "100%" : 320}
              autoComplete="off"
              placeholder="비워 두면 최근 50건 조회"
              onKeyDown={submit}
              onChange={(value) => {
                changeEvent(value);
                clear();
              }}
            />
            <Button label="조회" variant="primary" isLoading={busy} onClick={() => search()} />
            <Button label="내 이력" variant="ghost" onClick={() => search(true)} />
          </HStack>
          {error && <Banner status="error" title={error} />}
          {data && data.view !== "personal" && (
            <Detail>
              {data.view === "organization" ? "조직 관리" : "내 이력"} · {data.organization} · 정책 v{data.revision}
              {data.view === "organization" && " · 배정 계정 " + data.assigned_users + "개"} · {checked} 조회
            </Detail>
          )}
        </VStack>
      }
    >
      {data &&
        (data.view === "personal" ? (
          <EmptyState title="현재 계정에 배정된 조직 도구가 없습니다." />
        ) : (
          <>
            <Section
              title="조직 도구"
              note={
                data.view === "organization"
                  ? "조직 정책에 포함된 도구입니다. 실제 권한은 사용자마다 다릅니다."
                  : "개인 MCP와 자동 라우팅은 이 계정의 조직 도구에 포함되지 않습니다."
              }
            />
            <List hasDividers>
              {data.tools.map((tool) => {
                const device = tool.requires === "registered-device";
                return (
                  <Entry
                    key={tool.name}
                    title={tool.name}
                    note={device ? "등록 기기 필요" : "사용자 인가 필요"}
                    status={reasons.get(tool.state ?? "") ?? (device ? "기기 증명 미지원" : "사용자별 확인")}
                  />
                );
              })}
            </List>
            <Section
              title="호출 이력"
              note="Gateway가 확인한 호출 결과입니다. 외부 전송 성공이나 기기 신원을 증명하지 않습니다."
            />
            {data.events.length === 0 ? (
              <EmptyState title="조건에 맞는 기록이 없습니다." description="최근 호출은 저장 후 표시됩니다." />
            ) : (
              <List hasDividers>
                {data.events.map((entry, i) => (
                  <Entry
                    key={entry.event_id + i}
                    title={entry.tool_name + " · " + time(entry.created_at)}
                    note={
                      (data.view === "organization" ? entry.user_id + " · " : "") +
                      "정책 v" +
                      entry.revision +
                      " · 사건 " +
                      entry.event_id
                    }
                    status={reasons.get(entry.reason) ?? reasons.get(entry.status) ?? "미확인"}
                  />
                ))}
              </List>
            )}
            {data.view === "organization" && (
              <>
                <Section
                  title="기기별 마지막 보고"
                  note={
                    "보고가 도착한 기기만 표시합니다. IAM 등록 상태와 원격 호출 기기는 별도로 확인하세요." +
                    (data.reports.truncated ? " 최대 100대까지 표시합니다." : "")
                  }
                />
                {data.reports.devices.length === 0 ? (
                  <EmptyState title="수신한 기기 보고가 없습니다." />
                ) : (
                  <List hasDividers>
                    {data.reports.devices.map((d) => (
                      <Entry
                        key={d.device + "-" + d.subject}
                        title={d.device + " · " + d.subject}
                        note={
                          "로컬 정책 " +
                          (d.policy?.revision ? "v" + d.policy.revision : "미확인") +
                          " · 관측 " +
                          time(d.observed_at) +
                          " · 수신 " +
                          time(d.received_at)
                        }
                        status={deviceState(d)}
                      />
                    ))}
                  </List>
                )}
              </>
            )}
          </>
        ))}
    </PageFrame>
  );
}
