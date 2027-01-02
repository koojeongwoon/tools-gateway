import { useEffect, useState } from "react";
import { HStack, VStack, StackItem } from "@astryxdesign/core/Layout";
import { Text } from "@astryxdesign/core/Text";
import { Icon } from "@astryxdesign/core/Icon";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { List, ListItem } from "@astryxdesign/core/List";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { TextInput } from "@astryxdesign/core/TextInput";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { ArrowPathIcon, ServerStackIcon } from "@heroicons/react/24/outline";
import type { CatalogManagement } from "../application/catalogManagement";
import { can, labels } from "../domain/gatewayPermissions";
import { api, useData, type PageProps } from "./api";
import { McpConnection, support, useScans, type Connection } from "./mcp";
import { Detail, Loading, PageFrame, Pick } from "./parts";

type Server = Awaited<ReturnType<CatalogManagement["save"]>>;
type Inspection = Awaited<ReturnType<CatalogManagement["inspect"]>>;
type Item = Inspection["items"][number];
const request = { action: "servers" };
const kinds = { all: "전체", resource: "리소스", prompt: "프롬프트" };
const selected = (item: Item, changes?: Set<string>) => (changes?.has(item.key) ? !item.selected : item.selected);

export function Catalog(props: PageProps) {
  const state = useData<{ mcp: Connection; servers: Server[] }>("catalog", false, request);
  if (!state.data)
    return (
      <PageFrame title={labels.catalog}>
        <Loading {...state} />
      </PageFrame>
    );
  if (!state.data.servers.length)
    return (
      <PageFrame
        title={labels.catalog}
        toolbar={
          <HStack>
            <McpConnection mode={state.data.mcp} destination="/catalog" busy={props.busy} run={props.run} />
          </HStack>
        }
      >
        <EmptyState
          title="관리할 수 있는 서버가 없습니다."
          description="개인 MCP 서버를 등록하면 공개할 항목을 선택할 수 있습니다. 공용 서버는 시스템 관리자만 설정할 수 있습니다."
          actions={
            can(props.actor.grants, "servers") && (
              <Button label="MCP 서버 보기" onClick={() => props.go("servers")} />
            )
          }
        />
      </PageFrame>
    );
  const selectedServer = props.selection.server;
  if (selectedServer && !state.data.servers.some((server) => server.id === selectedServer))
    return (
      <PageFrame title={labels.catalog}>
        <EmptyState
          title="선택한 서버를 찾을 수 없습니다."
          description="서버가 삭제되었거나 관리 권한이 변경되었을 수 있습니다."
          actions={<Button label="다른 서버 보기" onClick={() => props.go("catalog", {})} />}
        />
      </PageFrame>
    );
  return <Publication {...props} {...state.data} />;
}

function Publication({
  servers,
  mcp,
  actor,
  busy,
  dirty,
  go,
  run,
  selection: route,
}: PageProps & { servers: Server[]; mcp: Connection }) {
  const writable = can(actor.grants, "catalog", "U");
  const small = useMediaQuery("(max-width: 34em)");
  const [first] = useState(() => route.server ?? servers[0].id);
  const { results, put } = useScans<Inspection>(servers, "inspect", first);
  const id = route.server ?? servers[0].id;
  const [kind, filter] = useState("all");
  const [query, search] = useState("");
  const [drafts, setDrafts] = useState(new Map<string, Set<string>>());
  const [saved, mark] = useState("");
  const changes = drafts.get(id);
  const result = results.get(id);
  const data = result?.data;
  const server = data ?? servers.find((s) => s.id === id)!;
  const items = data?.items ?? [];
  const needle = query.trim().toLocaleLowerCase();
  const rows = items.filter(
    (item) =>
      (kind === "all" || item.kind === kind) &&
      [item.name, item.exposed, item.grant].some((value) => value.toLocaleLowerCase().includes(needle)),
  );
  const selection = items.filter((item) => selected(item, changes));
  const resources = selection.filter((item) => item.kind === "resource").length;
  const overLimit = resources > 128 || selection.length - resources > 128;
  const login = [...results.values()].some((r) => r.data?.resource === "login" || r.data?.prompt === "login");
  const notes: string[] = [];
  if (server.origin === "yaml") notes.push("저장하면 현재 YAML의 공개 목록을 여기서 선택한 항목으로 대체합니다.");
  if (server.origin === "changed")
    notes.push("서버 정보가 바뀌어 기존 공개를 중지했습니다. 항목을 다시 확인하세요.");
  for (const k of ["resource", "prompt"] as const)
    if (data && data[k] !== "ok") notes.push(kinds[k] + " " + support[data[k]]);
  if (login && mcp === "disabled") notes.push("관리자에게 웹 콘솔용 MCP 인증 설정을 요청하세요.");
  useEffect(() => dirty(drafts.size > 0), [dirty, drafts]);
  function edit(key?: string) {
    mark("");
    const next = new Map(drafts);
    const delta = new Set(changes);
    if (key) {
      if (delta.has(key)) delta.delete(key);
      else delta.add(key);
    }
    if (key && delta.size) next.set(id, delta);
    else next.delete(id);
    setDrafts(next);
  }
  function save() {
    if (!writable || !changes || !data || overLimit) return;
    run(async () => {
      const keys = selection.map((item) => item.key);
      const saved = await api<Server>("catalog", "POST", {
        action: "publish",
        id,
        version: data.version,
        keys,
      });
      const updated = items
        .map((item) => ({ ...item, selected: selected(item, changes) }))
        .filter((item) => item.found || item.selected);
      put(id, { data: { ...data, ...saved, items: updated } });
      edit();
      mark(id);
    });
  }
  const options = servers.map((s) => {
    const scan = results.get(s.id);
    const note = drafts.has(s.id)
      ? "저장 전"
      : !scan
        ? "탐색 중"
        : scan.data
          ? "공개 " + scan.data.count
          : "탐색 실패";
    return { value: s.id, label: s.prefix + " · " + (s.personal ? "개인" : "공용") + " · " + note };
  });
  const filters = Object.entries(kinds).map(([value, name]) => ({
    value,
    label: name + " " + items.filter((item) => value === "all" || item.kind === value).length,
  }));
  return (
    <PageFrame
      title={labels.catalog}
      subtitle="MCP 클라이언트에 공개할 리소스와 프롬프트를 서버별로 선택합니다. 새 항목은 기본 비공개입니다."
      toolbar={
        <VStack gap={3}>
          <HStack gap={2} vAlign="center" wrap="wrap">
            {servers.length === 1 ? (
              <HStack gap={2} vAlign="center">
                <Icon icon={ServerStackIcon} color="secondary" />
                <Text weight="semibold" wordBreak="break-word">
                  {server.prefix}
                </Text>
                <Detail>{server.personal ? "개인 서버" : "공용 서버"}</Detail>
              </HStack>
            ) : (
              <Pick
                label="서버 선택"
                hidden
                width={small ? "100%" : 300}
                options={options}
                value={id}
                disabled={busy}
                change={(value) => {
                  go("catalog", { server: value });
                  filter("all");
                  search("");
                  mark("");
                }}
              />
            )}
            <Button
              label="다시 탐색"
              size="sm"
              variant="ghost"
              icon={<Icon icon={ArrowPathIcon} />}
              isDisabled={!result || !!changes || busy}
              onClick={() =>
                run(async () => {
                  mark("");
                  const next = await api<Inspection>("catalog", "POST", { action: "inspect", id });
                  put(id, { data: next });
                })
              }
            />
            <McpConnection
              mode={login && mcp !== "disabled" ? "disconnected" : mcp}
              destination="/catalog"
              selection={{ server: id }}
              busy={busy || drafts.size > 0}
              run={run}
            />
          </HStack>
          <Detail>
            {server.personal
              ? "내 계정에 연결한 MCP 클라이언트에서만 사용할 수 있습니다."
              : "항목별 권한 또는 " +
                server.prefix +
                ".* 권한이 있는 사용자가 이용할 수 있습니다. 거부 규칙이 우선합니다."}
          </Detail>
          {notes.length > 0 && <Banner status="warning" title={notes.join(" · ")} />}
          {data && (
            <HStack gap={2} wrap="wrap" vAlign="center" hAlign="between">
              {small ? (
                <Pick label="항목 종류" hidden width="100%" options={filters} value={kind} change={filter} />
              ) : (
                <SegmentedControl label="항목 종류" layout="hug" value={kind} onChange={filter}>
                  {filters.map((option) => (
                    <SegmentedControlItem key={option.value} {...option} />
                  ))}
                </SegmentedControl>
              )}
              <TextInput
                label="항목 검색"
                type="search"
                isLabelHidden
                startIcon="search"
                hasClear
                value={query}
                onChange={search}
                width={small ? "100%" : 260}
                placeholder="이름, 공개 주소, 권한 검색"
              />
            </HStack>
          )}
        </VStack>
      }
      footer={
        data && (
          <VStack gap={3}>
            <HStack wrap="wrap" hAlign="between" gap={2} vAlign="center">
              <Text weight="medium" color={changes ? "accent" : "primary"}>
                {changes
                  ? "변경 " + changes.size + "개 · 저장 후 " + selection.length + "개 공개"
                  : (saved === id ? "저장 완료 · " : "") + "공개 " + data.count + "개"}
                {!writable && " · 읽기 전용"}
              </Text>
              {writable && (
                <HStack gap={2}>
                  <Button label="되돌리기" variant="ghost" isDisabled={busy || !changes} onClick={() => edit()} />
                  <Button
                    label="변경 저장"
                    variant="primary"
                    isDisabled={busy || !changes || overLimit}
                    onClick={save}
                  />
                </HStack>
              )}
            </HStack>
            {overLimit && (
              <Banner status="error" title="서버별로 리소스와 프롬프트를 각각 128개까지 공개할 수 있습니다." />
            )}
            {drafts.size > Number(!!changes) && <Detail>다른 서버에도 저장 전 변경 사항이 있습니다.</Detail>}
            <Detail>
              목록을 탐색할 때는 본문이나 프롬프트 결과를 가져오지 않습니다. 리소스는 고정 URI만 지원합니다.
            </Detail>
          </VStack>
        )
      }
    >
      {!result ? (
        <VStack padding={4}>
          <Detail>서버별 항목을 탐색하고 있습니다…</Detail>
        </VStack>
      ) : result.error ? (
        <EmptyState title="서버를 탐색하지 못했습니다." description={result.error} />
      ) : !rows.length ? (
        <EmptyState
          title={needle || kind !== "all" ? "조건에 맞는 항목이 없습니다." : "공개할 수 있는 항목이 없습니다."}
        />
      ) : (
        <List hasDividers>
          {rows.map((item) => {
            const checked = selected(item, changes);
            return (
              <ListItem
                key={item.key}
                align="start"
                startContent={
                  writable && (
                    <CheckboxInput
                      label={item.name + " 공개"}
                      isLabelHidden
                      value={checked}
                      isDisabled={busy}
                      onChange={() => edit(item.key)}
                    />
                  )
                }
                label={
                  <VStack gap={2}>
                    <HStack gap={2} wrap="wrap" vAlign="center">
                      <Text color="accent" type="supporting" weight="medium">
                        {kinds[item.kind]}
                      </Text>
                      <StackItem size="fill">
                        <Text weight="semibold" wordBreak="break-word">
                          {item.name}
                        </Text>
                      </StackItem>
                      <Text type="supporting" color={checked || changes?.has(item.key) ? "accent" : "secondary"}>
                        {checked ? "공개" : "비공개"}
                        {changes?.has(item.key) && " 예정"}
                      </Text>
                    </HStack>
                    {item.description && <Detail>{item.description}</Detail>}
                    <Text type="supporting" wordBreak="break-all">
                      {item.exposed}
                    </Text>
                    <Detail>필요 권한 · {item.grant}</Detail>
                    {!item.found && (
                      <Text weight="medium">현재 목록에서 찾을 수 없습니다. 공개를 해제할 수 있습니다.</Text>
                    )}
                  </VStack>
                }
              />
            );
          })}
        </List>
      )}
    </PageFrame>
  );
}
