import { useState } from "react";
import { HStack, VStack, StackItem } from "@astryxdesign/core/Layout";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Button } from "@astryxdesign/core/Button";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { ArrowPathIcon, PlusIcon } from "@heroicons/react/24/outline";
import { labels, can, type Workspace } from "../domain/gatewayPermissions";
import { api, useData, type PageProps } from "./api";
import { PageFrame, Detail, McpAddress, Pick, Loading, opt } from "./parts";

const date = (time: string) => new Date(time).toLocaleString("ko-KR");
interface Upstream {
  id: string;
  toolPrefix: string;
  description: string | null;
  endpointUrl: string;
  isEnabled: boolean;
}
interface Key {
  id: string;
  name: string;
  is_active: boolean;
  key_prefix: string;
  allowed_scopes: string[];
  expires_at: string | null;
}
interface Permissions {
  toolPatterns: string[];
  tools: string[];
  managed?: boolean;
  services: { service_name: string; allowed_actions: string[] }[];
}
interface ActivityRow {
  id: string;
  tool: string;
  clientId: string | null;
  createdAt: string;
  actor: string;
  description: string;
  status: string;
  code: number;
  duration: number;
  expiresAt: string;
}
const callStatus: Record<string, string> = {
  SUCCESS: "성공",
  FORBIDDEN: "거부",
  ERROR: "오류",
  SECURITY_VIOLATION: "보안 정책 위반",
};
const callTitle = (tool: string) => (tool === "gateway.unlisted" ? "목록에 없는 도구" : tool);
export function Activity({ page, actor, busy, run, go }: PageProps & { page: "calls" | "changes" | "approvals" }) {
  const state = useData<ActivityRow[]>("access/" + page, page === "approvals");
  const [decision, decide] = useState<{ row: ActivityRow; approve: boolean }>();
  const [query, search] = useState("");
  const pending = page === "approvals";
  if (!state.data) return <Loading {...state} />;
  const searchLabel = pending
    ? "요청 ID·클라이언트·도구 검색"
    : page === "calls"
      ? "클라이언트·도구·상태 코드 검색"
      : "변경 내용·작업자 검색";
  const words = query.toLowerCase().trim().split(/\s+/);
  const rows = state.data.filter((row) => {
    const fields =
      page === "changes"
        ? [row.actor, row.description]
        : pending
          ? [row.id, row.clientId, row.tool]
          : [row.clientId, row.tool, callTitle(row.tool), row.status, callStatus[row.status], row.code];
    const text = fields.join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const canInspect = can(actor.grants, "clients") && can(actor.grants, "tools");
  function inspect(clientId: string) {
    // Match the live profile on demand. A historical OAuth ID is not a policy
    // identifier and never goes into the browser URL.
    run(async () => {
      const { clients } = await api<Workspace>("access/clients");
      const profile = clients.find((item) => item.clientId === clientId);
      return profile ? { menu: "tools", client: profile.id } : { menu: "clients" };
    });
  }
  return (
    <PageFrame
      title={labels[page]}
      subtitle={
        pending
          ? "요청 ID를 대조하세요. 승인하면 최초 요청 후 5분 이내에 같은 요청을 한 번만 재시도할 수 있습니다."
          : page === "calls"
            ? "내 계정으로 요청한 최근 100건입니다. 호출 인자와 응답 본문은 표시하지 않습니다."
            : "최근 100건의 메뉴·도구 권한 변경과 승인 내역입니다."
      }
      action={
        <Button label="새로고침" icon={<Icon icon={ArrowPathIcon} />} isDisabled={busy} onClick={state.reload} />
      }
      toolbar={
        (!!state.data.length || !!query) && (
          <VStack gap={2}>
            <HStack gap={2} vAlign="center" wrap="wrap">
              <StackItem size="fill">
                <TextInput
                  label={searchLabel}
                  isLabelHidden
                  type="search"
                  size="lg"
                  startIcon="search"
                  placeholder={searchLabel}
                  hasClear
                  width="100%"
                  value={query}
                  onChange={search}
                />
              </StackItem>
              <Detail>
                {rows.length} / {state.data.length}건
              </Detail>
            </HStack>
            {page === "calls" && rows.some((row) => row.code === 403) && can(actor.grants, "approvals") && (
              <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
                <Detail>403 응답 중 승인 요청 ID를 받은 경우, 실행 승인에서 같은 ID를 확인하세요.</Detail>
                <Button size="sm" label="승인 요청 보기" onClick={() => go("approvals")} />
              </HStack>
            )}
          </VStack>
        )
      }
    >
      {!state.data.length && <EmptyState title={pending ? "대기 중인 요청이 없습니다." : "기록이 없습니다."} />}
      {!!state.data.length && !rows.length && (
        <EmptyState
          title="검색 결과가 없습니다."
          actions={<Button label="검색 지우기" onClick={() => search("")} />}
        />
      )}
      <List hasDividers>
        {rows.map((row) => (
          <ListItem
            key={row.id}
            label={
              <VStack gap={2}>
                <HStack gap={2} wrap="wrap" vAlign="center">
                  <StackItem size="fill">
                    <VStack gap={1}>
                      {page === "changes" ? (
                        row.description.split("\n").map((line, i) => (
                          <Text key={i} wordBreak="break-word">
                            {line}
                          </Text>
                        ))
                      ) : (
                        <Text weight="semibold" wordBreak="break-word">
                          {page === "calls" ? callTitle(row.tool) : row.tool}
                        </Text>
                      )}
                      <Detail>
                        {[date(row.createdAt), page === "changes" ? row.actor : row.clientId]
                          .filter(Boolean)
                          .join(" · ")}
                      </Detail>
                      {pending && (
                        <Detail>
                          요청 ID {row.id} · 만료 {date(row.expiresAt)}
                        </Detail>
                      )}
                    </VStack>
                  </StackItem>
                  {page === "calls" && (
                    <HStack vAlign="center" wrap="wrap" gap={2}>
                      <Detail>
                        {callStatus[row.status] ?? row.status} · {row.code} · {row.duration} ms
                      </Detail>
                      {row.code === 403 && row.clientId && canInspect && (
                        <Button
                          size="sm"
                          label="클라이언트 확인"
                          isDisabled={busy}
                          onClick={() => inspect(row.clientId!)}
                        />
                      )}
                    </HStack>
                  )}
                </HStack>
                {pending && can(actor.grants, "approvals", "U") && (
                  <HStack gap={2} hAlign="end">
                    <Button label="거절" isDisabled={busy} onClick={() => decide({ row, approve: false })} />
                    <Button
                      label="이번만 승인"
                      variant="primary"
                      isDisabled={busy}
                      onClick={() => decide({ row, approve: true })}
                    />
                  </HStack>
                )}
              </VStack>
            }
          />
        ))}
      </List>
      <AlertDialog
        isOpen={!!decision}
        title={decision?.approve ? "이 요청을 한 번 허용할까요?" : "이 요청을 거절할까요?"}
        description={decision ? [decision.row.clientId, decision.row.tool, decision.row.id].join(" · ") : ""}
        actionLabel={decision?.approve ? "승인" : "거절"}
        cancelLabel="취소"
        onOpenChange={(open) => {
          if (!open) decide(undefined);
        }}
        onAction={() => {
          if (decision)
            run(
              async () => {
                await api("access/approvals/" + decision.row.id, "POST", { approve: decision.approve });
              },
              decision.approve
                ? "승인했습니다. 만료 전에 같은 클라이언트에서 다시 요청하세요."
                : "요청을 거절했습니다.",
            );
        }}
      />
    </PageFrame>
  );
}

function Basics() {
  const state = useData<Permissions>("permissions");
  if (!state.data) return <Loading {...state} />;
  const { services, toolPatterns, tools, managed } = state.data;
  return (
    <PageFrame title={labels.permissions} subtitle="클라이언트 정책은 기존 권한 범위 안에서만 적용됩니다.">
      <VStack gap={3} padding={4}>
        <McpAddress />
        {managed ? (
          <Text>조직에서 배정한 권한을 사용합니다.</Text>
        ) : (
          <>
            <Text weight="semibold">도구 패턴</Text>
            <Text wordBreak="break-word">{toolPatterns.join(" · ") || "부여된 패턴이 없습니다."}</Text>
            {!!services.length && (
              <>
                <Text weight="semibold">서비스 권한</Text>
                {services.map((item) => (
                  <Detail key={item.service_name}>
                    {item.service_name} · {item.allowed_actions.join(", ")}
                  </Detail>
                ))}
              </>
            )}
            {!!tools.length && (
              <>
                <Text weight="semibold">공용 도구</Text>
                <Detail>{tools.join(" · ")}</Detail>
              </>
            )}
          </>
        )}
      </VStack>
    </PageFrame>
  );
}

function KeyForm({ run, busy, dirty, close }: PageProps & { close(): void }) {
  const state = useData<{ patterns: string[] }>("keys/options");
  const [name, setName] = useState("");
  const [scopes, choose] = useState<string[]>([]);
  const [secret, reveal] = useState("");
  const [copied, copiedKey] = useState(false);
  if (!state.data) return <Loading {...state} />;
  if (secret)
    return (
      <PageFrame title="API 키 발급 완료" narrow subtitle="이 화면을 닫으면 키를 다시 볼 수 없습니다.">
        <VStack padding={4} gap={4}>
          <TextInput label="발급된 API 키" value={secret} isReadOnly autoComplete="off" width="100%" />
          <HStack gap={2} hAlign="end">
            <Button
              label={copied ? "복사 완료" : "복사"}
              onClick={() =>
                run(async () => {
                  await navigator.clipboard.writeText(secret);
                  copiedKey(true);
                })
              }
            />
            <Button variant="primary" label="닫기" onClick={close} />
          </HStack>
        </VStack>
      </PageFrame>
    );
  return (
    <PageFrame
      title="API 키 발급"
      narrow
      subtitle="이 키에 부여할 범위를 선택하세요. /mcp 연결에는 OAuth가 필요합니다."
      footer={
        <HStack gap={2} hAlign="end">
          <Button label="취소" onClick={close} isDisabled={busy} />
          <Button
            label="발급"
            variant="primary"
            isLoading={busy}
            isDisabled={!name.trim() || name.trim().length > 100 || !scopes.length || scopes.length > 100}
            onClick={() =>
              run(async () => {
                const data = await api<{ plainKey: string }>("keys", "POST", {
                  name: name.trim(),
                  toolPatterns: scopes,
                });
                reveal(data.plainKey);
                dirty(false);
              })
            }
          />
        </HStack>
      }
    >
      <VStack padding={4} gap={4}>
        <TextInput
          label="키 이름"
          isRequired
          width="100%"
          value={name}
          onChange={(v) => {
            setName(v);
            dirty(true);
          }}
        />
        <Text weight="semibold">허용할 도구</Text>
        {!state.data.patterns.length && <Detail>선택할 수 있는 도구가 없습니다.</Detail>}
        {state.data.patterns.map((pattern) => (
          <CheckboxInput
            key={pattern}
            label={pattern}
            value={scopes.includes(pattern)}
            onChange={(value) => {
              choose(value ? [...scopes, pattern] : scopes.filter((x) => x !== pattern));
              dirty(true);
            }}
          />
        ))}
      </VStack>
    </PageFrame>
  );
}
function ServerForm({ run, dirty, busy, server, close }: PageProps & { server?: Upstream; close(): void }) {
  const [description, describe] = useState(server?.description ?? "");
  const [prefix, setPrefix] = useState("");
  const [url, setUrl] = useState("");
  const [kind, setKind] = useState("bearer");
  const [header, setHeader] = useState("X-API-Key");
  const [value, setValue] = useState("");
  const update = (set: (v: string) => void) => (v: string) => {
    dirty(true);
    set(v);
  };
  const valid =
    server ||
    (/^[a-z][a-z0-9_]{0,49}$/.test(prefix) &&
      url.startsWith("https://") &&
      (kind === "none" || value.trim()) &&
      (kind !== "custom_header" || !!header.trim()));
  return (
    <PageFrame
      narrow
      title={server ? server.toolPrefix + " 설명 수정" : "개인 MCP 서버 등록"}
      footer={
        <HStack gap={2} hAlign="end">
          <Button label="취소" onClick={close} isDisabled={busy} />
          <Button
            variant="primary"
            label={server ? "저장" : "등록"}
            isLoading={busy}
            isDisabled={!valid || description.length > 255 || description === server?.description}
            onClick={() =>
              run(
                async () => {
                  if (server) await api("upstreams/" + server.id, "PUT", { description });
                  else
                    await api("upstreams", "POST", {
                      toolPrefix: prefix,
                      endpointUrl: url,
                      authMode: "provider-credential",
                      authType: kind,
                      authHeaderName: kind === "bearer" ? "Authorization" : header,
                      ...(kind !== "none" && { authValue: value }),
                      description,
                    });
                },
                server ? "서버 설명을 변경했습니다." : "MCP 서버를 등록했습니다.",
              )
            }
          />
        </HStack>
      }
    >
      <VStack padding={4} gap={4}>
        {!server && (
          <>
            <TextInput
              label="도구 접두사"
              description="영문 소문자로 시작하는 소문자, 숫자, 밑줄만 사용하세요."
              width="100%"
              isRequired
              value={prefix}
              onChange={update(setPrefix)}
            />
            <TextInput
              label="MCP 엔드포인트"
              type="url"
              width="100%"
              isRequired
              value={url}
              onChange={update(setUrl)}
            />
            <Pick
              label="인증 방식"
              width="100%"
              value={kind}
              change={(v) => {
                setValue("");
                update(setKind)(v);
              }}
              options={opt({
                bearer: "Bearer",
                api_key: "API 키",
                custom_header: "직접 지정한 헤더",
                none: "인증 없음",
              })}
            />
            {kind === "custom_header" && (
              <TextInput label="헤더 이름" value={header} onChange={update(setHeader)} width="100%" />
            )}
            {kind !== "none" && (
              <TextInput
                label="인증 값"
                type="password"
                autoComplete="off"
                width="100%"
                value={value}
                onChange={update(setValue)}
              />
            )}
          </>
        )}
        <TextInput label="설명" value={description} onChange={update(describe)} width="100%" />
      </VStack>
    </PageFrame>
  );
}

export function Resources({ page, ...props }: PageProps & { page: "servers" | "keys" | "permissions" }) {
  return page === "permissions" ? <Basics /> : <Manage page={page} {...props} />;
}
function Manage({ page, ...props }: PageProps & { page: "servers" | "keys" }) {
  const { actor, busy, dirty, run } = props;
  const keys = page === "keys";
  const path = keys ? "keys" : "upstreams";
  const state = useData<(Key | Upstream)[]>(path);
  const [editing, edit] = useState<Upstream | "new">();
  const [deleting, remove] = useState<{ id: string; name: string }>();
  const close = () => {
    edit(undefined);
    dirty(false);
    state.reload();
  };
  if (!state.data) return <Loading {...state} />;
  if (editing)
    return keys ? (
      <KeyForm {...props} close={close} />
    ) : (
      <ServerForm {...props} server={editing === "new" ? undefined : editing} close={close} />
    );
  return (
    <PageFrame
      title={labels[page]}
      subtitle={
        keys
          ? "API 키의 범위와 상태를 확인합니다. MCP 연결에는 OAuth를 사용합니다."
          : "직접 등록한 개인 MCP 서버를 관리합니다." +
            (can(actor.grants, "tools") ? " 공용·위임 서버의 도구는 도구 실행 권한에서 확인할 수 있습니다." : "")
      }
      action={
        can(actor.grants, page, "C") && (
          <Button
            label={keys ? "키 발급" : "서버 등록"}
            variant="primary"
            icon={<Icon icon={PlusIcon} />}
            onClick={() => edit("new")}
          />
        )
      }
    >
      {!state.data.length && (
        <EmptyState
          title={keys ? "발급된 키가 없습니다." : "등록된 개인 서버가 없습니다."}
          actions={
            !keys &&
            can(actor.grants, "tools") && <Button label="서버별 도구 보기" onClick={() => props.go("tools", {})} />
          }
        />
      )}
      <List hasDividers>
        {state.data.map((item) => {
          const name = "name" in item ? item.name : item.toolPrefix;
          return (
            <ListItem
              key={item.id}
              label={
                <VStack gap={2}>
                  <Text weight="semibold" wordBreak="break-word">
                    {name}
                  </Text>
                  {"key_prefix" in item ? (
                    <>
                      <Detail>
                        {item.key_prefix}… ·{" "}
                        {!item.is_active
                          ? "회수됨"
                          : item.expires_at && Date.parse(item.expires_at) < Date.now()
                            ? "만료"
                            : "활성"}
                      </Detail>
                      <Detail>{item.allowed_scopes.join(" · ")}</Detail>
                    </>
                  ) : (
                    <>
                      <Detail>
                        {item.endpointUrl} · {item.isEnabled ? "사용 설정 켜짐" : "사용 설정 꺼짐"}
                      </Detail>
                      {item.description && <Detail>{item.description}</Detail>}
                    </>
                  )}
                  <HStack gap={2} wrap="wrap" hAlign="end">
                    {"toolPrefix" in item && can(actor.grants, "tools") && (
                      <Button label="도구 권한" onClick={() => props.go("tools", { server: item.id })} />
                    )}
                    {"toolPrefix" in item && can(actor.grants, "catalog") && (
                      <Button
                        label="리소스·프롬프트 공개"
                        variant="ghost"
                        onClick={() => props.go("catalog", { server: item.id })}
                      />
                    )}
                    {"toolPrefix" in item && can(actor.grants, page, "U") && (
                      <Button label="설명 수정" onClick={() => edit(item)} />
                    )}
                    {can(actor.grants, page, "D") && (!("is_active" in item) || item.is_active) && (
                      <Button
                        variant="ghost"
                        isDisabled={busy}
                        label={keys ? "키 회수" : "삭제"}
                        onClick={() => remove({ id: item.id, name })}
                      />
                    )}
                  </HStack>
                </VStack>
              }
            />
          );
        })}
      </List>
      <AlertDialog
        isOpen={!!deleting}
        title={keys ? "키를 회수할까요?" : "개인 MCP 서버를 삭제할까요?"}
        description={(deleting?.name ?? "") + " 연결을 더 이상 사용할 수 없습니다."}
        actionLabel={keys ? "회수" : "삭제"}
        cancelLabel="취소"
        onOpenChange={(open) => {
          if (!open) remove(undefined);
        }}
        onAction={() => {
          if (deleting)
            run(
              async () => {
                await api(path + "/" + deleting.id, "DELETE");
              },
              keys ? "키를 회수했습니다." : "서버를 삭제했습니다.",
            );
        }}
      />
    </PageFrame>
  );
}
