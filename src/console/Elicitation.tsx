import { useEffect, useState } from "react";
import { HStack, VStack } from "@astryxdesign/core/Layout";
import { Text } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { TextArea } from "@astryxdesign/core/TextArea";
import { List, ListItem } from "@astryxdesign/core/List";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import type { ElicitationSettings } from "../application/elicitationSettings";
import { can, labels } from "../domain/gatewayPermissions";
import { api, useData, type PageProps } from "./api";
import { Detail, Loading, PageFrame } from "./parts";

type Setting = Awaited<ReturnType<ElicitationSettings["save"]>>;
const request = { action: "inputSettings" };
const splitHosts = (value: string) =>
  value
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);

export function Elicitation({ actor, busy, dirty, run }: PageProps) {
  const state = useData<{ servers: Setting[] }>("catalog", false, request);
  const writable = can(actor.grants, "elicitation", "U");
  const [modified, track] = useState(new Set<string>());
  useEffect(() => dirty(modified.size > 0), [dirty, modified]);
  return (
    <PageFrame
      title={labels.elicitation}
      narrow
      subtitle="서버가 작업 중에 요청할 수 있는 확인 폼과 외부 링크를 설정합니다. 비밀번호나 API 키는 폼에 입력하지 마세요."
      footer={
        <Detail>
          변경한 설정은 다음 호출부터 적용됩니다. 클라이언트와 서버가 모두 지원할 때만 입력 요청이 표시됩니다. 기존
          도구 권한과 공개 범위는 유지됩니다.
        </Detail>
      }
    >
      {!state.data ? (
        <Loading {...state} />
      ) : !state.data.servers.length ? (
        <EmptyState
          title="관리할 수 있는 서버가 없습니다."
          description="공용 서버와 조직 전용 서버의 설정은 시스템 관리자만 변경할 수 있습니다."
        />
      ) : (
        <List hasDividers>
          {state.data.servers.map((server) => (
            <ListItem
              key={server.id}
              label={
                <InputEditor
                  server={server}
                  busy={busy}
                  run={run}
                  writable={writable}
                  changed={modified.has(server.id)}
                  mark={(value) =>
                    track((previous) => {
                      const next = new Set(previous);
                      if (value) next.add(server.id);
                      else next.delete(server.id);
                      return next;
                    })
                  }
                />
              }
            />
          ))}
        </List>
      )}
    </PageFrame>
  );
}

function InputEditor({
  server,
  busy,
  run,
  writable,
  changed,
  mark,
}: Pick<PageProps, "busy" | "run"> & {
  server: Setting;
  writable: boolean;
  changed: boolean;
  mark(value: boolean): void;
}) {
  const [saved, set] = useState(server);
  const [form, allow] = useState(server.form);
  const [hosts, enter] = useState(server.domains.join("\n"));
  const [success, show] = useState(false);
  const domains = splitHosts(hosts);
  const invalid = domains.length > 16 || domains.some((host) => host.length > 253);
  function edit(nextForm: boolean, nextHosts: string) {
    allow(nextForm);
    enter(nextHosts);
    mark(nextForm !== saved.form || splitHosts(nextHosts).join("\n") !== saved.domains.join("\n"));
    show(false);
  }
  function save() {
    if (!writable || !changed || invalid) return;
    run(async () => {
      const next = await api<Setting>("catalog", "POST", {
        action: "saveInput",
        id: saved.id,
        version: saved.version,
        form,
        domains,
      });
      set(next);
      allow(next.form);
      enter(next.domains.join("\n"));
      mark(false);
      show(true);
    });
  }
  return (
    <VStack gap={3} paddingBlock={2}>
      <HStack wrap="wrap" vAlign="center" gap={2}>
        <Text weight="semibold" wordBreak="break-word">
          {saved.prefix}
        </Text>
        <Detail>
          {saved.personal ? "개인 서버" : saved.organization ? "조직 전용" : "공용 서버"}
          {!writable && " · 읽기 전용"}
        </Detail>
      </HStack>
      {saved.changed && <Text weight="medium">연결 정보가 바뀌어 기존 설정을 중지했습니다.</Text>}
      <CheckboxInput
        label={saved.prefix + " 확인 폼 허용"}
        value={form}
        isDisabled={!writable || busy}
        description={
          !saved.personal && saved.prefix === "knowledge"
            ? "폼을 차단하면 지식 저장과 학습 후보 승인·거절을 완료할 수 없습니다."
            : "작업에 필요한 추가 정보나 승인을 요청할 수 있습니다."
        }
        onChange={(value) => edit(value, hosts)}
      />
      <TextArea
        label={saved.prefix + " 외부 링크 허용 도메인"}
        value={hosts}
        rows={2}
        width="100%"
        description="HTTPS 호스트를 한 줄에 하나씩 입력하세요. 하위 도메인은 각각 등록하고, 외부 링크를 차단하려면 비워 두세요."
        autoComplete="off"
        placeholder="login.example.com"
        isDisabled={!writable || busy}
        onChange={(value) => edit(form, value)}
        status={invalid ? { type: "error", message: "도메인은 253자 이내로 최대 16개까지 입력하세요." } : undefined}
      />
      <HStack gap={2} hAlign="between" wrap="wrap" vAlign="center">
        <Detail>
          {changed
            ? "저장 전 변경 사항이 있습니다."
            : (success ? "저장 완료 · " : "") +
              "확인 폼 " +
              (saved.form ? "허용" : "차단") +
              " · 외부 링크 " +
              (saved.domains.length ? saved.domains.length + "곳 허용" : "차단")}
        </Detail>
        {writable && (
          <HStack gap={2}>
            <Button
              label="되돌리기"
              variant="ghost"
              isDisabled={busy || !changed}
              onClick={() => edit(saved.form, saved.domains.join("\n"))}
            />
            <Button label="변경 저장" variant="primary" isDisabled={busy || invalid || !changed} onClick={save} />
          </HStack>
        )}
      </HStack>
    </VStack>
  );
}
