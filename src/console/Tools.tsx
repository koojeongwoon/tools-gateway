import { useState } from "react";
import { HStack, VStack, StackItem } from "@astryxdesign/core/Layout";
import {
  Table,
  TableHeader,
  TableHeaderCell,
  TableRow,
  TableBody,
  TableCell,
} from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Icon } from "@astryxdesign/core/Icon";
import { Button } from "@astryxdesign/core/Button";
import { List, ListItem } from "@astryxdesign/core/List";
import { Collapsible, CollapsibleGroup } from "@astryxdesign/core/Collapsible";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Banner } from "@astryxdesign/core/Banner";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import {
  CheckCircleIcon,
  HandRaisedIcon,
  NoSymbolIcon,
  ComputerDesktopIcon,
  BeakerIcon,
  EyeIcon,
  EyeSlashIcon,
  ServerStackIcon,
  GlobeAsiaAustraliaIcon,
  TableCellsIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowPathIcon,
  LockClosedIcon,
} from "@heroicons/react/24/outline";
import {
  can,
  modes,
  type Client,
  type GrantChange,
  type Mode,
  type ToolChoice,
  type ToolGroup,
  type ToolView,
} from "../domain/gatewayPermissions";
import { api, useData, type PageProps } from "./api";
import { Detail, Loading, PageFrame, Pick, Pending, Review, opt } from "./parts";
import { McpConnection } from "./mcp";
import { SetupReview, SetupSteps } from "./ClientSetup";

const inventoryRequest = {};

const kinds = {
  personal: "개인 서버",
  shared: "공용 서버",
  delegated: "위임 연결",
  enterprise: "조직 서버",
  gateway: "게이트웨이",
};
const icons = {
  allow: <Icon icon={CheckCircleIcon} color="success" size="sm" />,
  ask: <Icon icon={HandRaisedIcon} color="warning" size="sm" />,
  deny: <Icon icon={NoSymbolIcon} color="secondary" size="sm" />,
};
function ModeValue({ mode }: { mode: Mode }) {
  return (
    <HStack gap={1.5} vAlign="center">
      {icons[mode]}
      <Text weight="medium" color={mode === "deny" ? "secondary" : "primary"} textWrap="nowrap">
        {modes[mode]}
      </Text>
    </HStack>
  );
}
function ToolTitle({ tool }: { tool: ToolChoice }) {
  return (
    <VStack gap={0.5}>
      <Text weight="medium" wordBreak="break-word">
        {tool.title}
      </Text>
      <Detail>{tool.name}</Detail>
      {!tool.available && <Detail>현재 실행 불가</Detail>}
    </VStack>
  );
}
const key = (id: string, name: string) => id + ":" + name;
export function Tools(props: PageProps) {
  const [review, setReview] = useState<string>();
  if (review) return <SetupReview {...props} expected={review} back={() => setReview(undefined)} />;
  return <WorkspaceEditor {...props} reviewSetup={setReview} />;
}

type EditorProps = PageProps & { reviewSetup(revision: string): void };

function WorkspaceEditor(props: EditorProps) {
  const state = useData<ToolView>("access/tools", false, inventoryRequest);
  const { client, server } = props.selection;
  if (state.data && client && !(state.data.setup ?? state.data).clients.some((c) => c.id === client))
    return (
      <PageFrame title="도구 실행 권한">
        <EmptyState
          title="선택한 클라이언트를 찾을 수 없습니다."
          description="클라이언트가 삭제되었거나 다른 계정의 링크일 수 있습니다."
          actions={<Button label="클라이언트 다시 선택" onClick={() => props.go("tools", { server })} />}
        />
      </PageFrame>
    );
  return state.data ? <ToolEditor {...props} data={state.data} /> : <Loading {...state} />;
}
function ToolEditor({
  data,
  actor,
  selection,
  dirty,
  busy,
  go,
  refresh,
  run,
  reviewSetup,
}: EditorProps & { data: ToolView }) {
  const { groups: allGroups, connection, setup } = data;
  const { clients, rules, revision } = setup ?? data;
  const { server, client } = selection;
  const sources = server ? allGroups.filter((g) => g.id === server) : allGroups;
  const [query, search] = useState("");
  const needle = query.trim().toLowerCase();
  const groups = !needle
    ? sources
    : sources.flatMap((group) => {
        if (group.prefix.toLowerCase().includes(needle)) return [group];
        const tools = group.tools.filter(
          (tool) => tool.name.toLowerCase().includes(needle) || tool.title.toLowerCase().includes(needle),
        );
        return tools.length ? [{ ...group, tools }] : [];
      });
  const [changes, set] = useState(new Map<string, GrantChange>());
  const [folded, fold] = useState<Record<string, string[]>>({});
  const [review, showReview] = useState(false);
  const [comparing, compare] = useState(false);
  const [cursor, offset] = useState(0);
  const [test, report] = useState("");
  const mobile = useMediaQuery("(max-width: 42em)");
  const tiny = useMediaQuery("(max-width: 31em)");
  const narrow = useMediaQuery("(max-width: 24em)");
  const pageSize = useMediaQuery("(max-width: 63em)") ? 2 : 3;
  const start = Math.floor(cursor / pageSize) * pageSize;
  const writable = can(actor.grants, "tools", "U");
  const active = clients.find((c) => c.id === client) ?? clients[0];
  const comparison = comparing && !mobile && clients.length > 1;
  const visible = comparison ? clients.slice(start, start + pageSize) : active ? [active] : [];
  const tools = groups.flatMap((g) => g.tools);
  const panel = (comparison ? "compare" : (active?.id ?? "default")) + (needle ? ":search" : "");
  const open = groups.map((g) => g.id).filter((id) => !folded[panel]?.includes(id));
  const saved = new Map(rules.map((rule) => [key(rule.id, rule.tool), rule]));
  const entries = Array.from(changes.values());
  const available = new Set(allGroups.flatMap((g) => g.tools.filter((t) => t.available).map((t) => t.name)));
  const outdated = setup
    ? rules.filter(
        (rule) => !changes.has(key(rule.id, rule.tool)) && (rule.stale || !available.has(rule.tool)),
      )
    : [];
  const title = (id: string) => clients.find((c) => c.id === id)!.name;
  const details = entries.map((item) => {
    const id = key(item.id, item.tool);
    const before = saved.get(id);
    return {
      key: id,
      title: title(item.id) + " · " + item.tool,
      before: before?.stale ? "연결 변경으로 차단" : modes[before?.mode ?? "deny"],
      after: modes[item.mode],
      sensitive: item.mode === "allow" || item.mode === "deny",
    };
  });
  function update(next: Map<string, GrantChange>) {
    set(next);
    dirty(next.size > 0);
    report("");
  }
  function change(client: Client, tool: ToolChoice, mode: Mode) {
    if (!writable || (!tool.available && mode !== "deny")) return;
    const id = key(client.id, tool.name);
    const before = saved.get(id);
    const next = new Map(changes);
    if (!before?.stale && mode === (before?.mode ?? "deny")) next.delete(id);
    else next.set(id, { id: client.id, tool: tool.name, mode });
    update(next);
  }
  function value(client: Client, t: ToolChoice): Mode {
    const id = key(client.id, t.name);
    const stored = saved.get(id);
    return changes.get(id)?.mode ?? (stored?.stale ? "deny" : (stored?.mode ?? "deny"));
  }
  function policy(client: Client, tool: ToolChoice) {
    const mode = value(client, tool);
    const id = key(client.id, tool.name);
    const label = client.name + " " + tool.title + " 실행 권한";
    const previous = saved.get(id);
    if (!tool.available && !previous)
      return (
        <HStack gap={1} vAlign="center">
          <Icon icon={LockClosedIcon} color="secondary" />
          <Detail>차단</Detail>
        </HStack>
      );
    if (!writable) return <ModeValue mode={mode} />;
    if (previous && (!tool.available || previous.stale) && !changes.has(id)) {
      return (
        <Button
          label={setup ? "초안에서 차단" : "기존 권한 회수"}
          size="sm"
          isDisabled={busy}
          onClick={() => change(client, tool, "deny")}
        />
      );
    }
    return (
      <Pick
        label={label}
        hidden
        small
        width={136}
        value={mode}
        disabled={!tool.available || busy}
        options={opt(modes)}
        change={(v) => change(client, tool, v as Mode)}
        render={(v) => <ModeValue mode={v as Mode} />}
      />
    );
  }
  function count(group: ToolChoice[]) {
    return active && group.filter((t) => t.available && value(active, t) !== "deny").length;
  }
  const summary = (items: ToolChoice[]) =>
    active && !comparison
      ? count(items) + " / " + items.length + (setup ? "개 노출 예정" : "개 노출")
      : "도구 " + items.length + "개";
  function check(tool: ToolChoice) {
    run(async () => {
      const result = await api<{ mode: Mode; available: boolean }>("access/check", "POST", {
        id: active.id,
        tool: tool.name,
      });
      report(
        [
          active.name,
          tool.name,
          result.available ? modes[result.mode] : "서버 또는 기본 권한 확인 필요",
        ].join(" · "),
      );
      window.scrollTo({ top: 0, behavior: "instant" });
    });
  }
  function rows(group: ToolGroup) {
    if (!group.tools.length)
      return (
        <VStack padding={4}>
          <Detail>
            {group.state === "disconnected"
              ? "MCP에 연결하면 이 서버의 도구를 확인할 수 있습니다."
              : group.state === "unavailable"
                ? "서버에서 도구를 가져오지 못했습니다."
                : "현재 사용할 수 있는 도구가 없습니다."}
          </Detail>
        </VStack>
      );
    if (comparison)
      return (
        <Table density="balanced" dividers="rows" hasHover>
          <TableHeader>
            <TableRow isHeaderRow>
              <TableHeaderCell scope="col">도구</TableHeaderCell>
              {visible.map((c) => (
                <TableHeaderCell key={c.id} scope="col">
                  <HStack width={136}>
                    <Text weight="semibold" wordBreak="break-word">
                      {c.name}
                    </Text>
                  </HStack>
                </TableHeaderCell>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {group.tools.map((t) => (
              <TableRow key={t.name}>
                <TableHeaderCell scope="row">
                  <VStack width={224}>
                    <ToolTitle tool={t} />
                  </VStack>
                </TableHeaderCell>
                {visible.map((c) => (
                  <TableCell key={c.id}>{policy(c, t)}</TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      );
    return (
      <VStack paddingInlineStart={tiny ? 2 : mobile ? 6 : 10}>
        <List hasDividers>
          {group.tools.map((t) => {
            const shown = active && t.available && value(active, t) !== "deny";
            const controls = active ? (
              <>
                <HStack width={136} vAlign="center">
                  {policy(active, t)}
                </HStack>
                <HStack gap={1} hAlign="center" vAlign="center" width={tiny ? undefined : setup ? 92 : 70}>
                  <Icon icon={shown ? EyeIcon : EyeSlashIcon} color="secondary" size="sm" />
                  <Detail>
                    {shown ? "노출" : "숨김"}
                    {setup && " 예정"}
                  </Detail>
                </HStack>
                {!setup && (
                  <Button
                    isIconOnly
                    label={t.title + " 권한 확인"}
                    icon={<Icon icon={BeakerIcon} />}
                    variant="ghost"
                    isDisabled={busy || !!changes.size}
                    onClick={() => check(t)}
                  />
                )}
              </>
            ) : (
              <Detail>{revision ? "차단" : "기본 권한"}</Detail>
            );
            return (
              <ListItem
                key={t.name}
                label={
                  <VStack gap={tiny ? 1 : 0}>
                    <HStack gap={mobile ? 1 : 3} vAlign="center" paddingInlineStart={4}>
                      <StackItem size="fill">
                        <ToolTitle tool={t} />
                      </StackItem>
                      {!tiny && controls}
                    </HStack>
                    {tiny && (
                      <HStack gap={1} hAlign="between" vAlign="center">
                        {controls}
                      </HStack>
                    )}
                  </VStack>
                }
              />
            );
          })}
        </List>
      </VStack>
    );
  }
  function select(id: string) {
    go("tools", { client: id, server });
    compare(false);
    offset(0);
    report("");
  }
  const manage = can(actor.grants, "clients");
  function saveSetup(review: boolean) {
    if (!setup || busy) return;
    if (!entries.length) {
      if (review) reviewSetup(setup.revision);
      return;
    }
    run(
      async () => {
        const saved = await api<{ revision: string }>("access/setup/tools", "PUT", {
          revision: setup.revision,
          catalogRevision: setup.catalogRevision,
          changes: entries,
        });
        if (review) {
          dirty(false);
          reviewSetup(saved.revision);
        }
      },
      review ? undefined : "도구 권한을 초안에 저장했습니다. 기존 권한은 유지됩니다.",
    );
  }
  const setupActions = setup && (
    <HStack gap={2} wrap="wrap" vAlign="center">
      {changes.size > 0 ? (
        <Button label="초안 저장" onClick={() => saveSetup(false)} isDisabled={busy} />
      ) : (
        <Button label="클라이언트 편집" onClick={() => go("clients")} isDisabled={busy} />
      )}
      <Button
        label={changes.size ? "저장 후 검토" : "활성화 검토"}
        variant="primary"
        isDisabled={busy || outdated.length > 0}
        onClick={() => saveSetup(true)}
      />
    </HStack>
  );
  if (review)
    return (
      <Review
        changes={details}
        scope={(actor.organization ?? "내 계정") + " · 클라이언트별 도구 실행 권한"}
        busy={busy}
        back={() => showReview(false)}
        apply={() =>
          run(
            async () => {
              await api("access/tools", "PUT", { revision, changes: entries });
            },
            "도구 실행 권한 " + entries.length + "건을 적용했습니다.",
          )
        }
      />
    );
  const showTabs = clients.length <= 3 && clients.every((c) => c.name.length <= 9) && !narrow;
  return (
    <PageFrame
      title="도구 실행 권한"
      action={
        <HStack gap={1} wrap="wrap" vAlign="center">
          <Button
            variant="ghost"
            label="새로고침"
            icon={<Icon icon={ArrowPathIcon} />}
            isIconOnly
            onClick={refresh}
          />
          {setup ? (
            setupActions
          ) : changes.size > 0 ? (
            <Button
              variant="primary"
              label={"변경 " + changes.size + "건 검토"}
              onClick={() => showReview(true)}
            />
          ) : (
            manage && (
              <Button
                label={
                  clients.length
                    ? "클라이언트 관리"
                    : !revision && writable && can(actor.grants, "clients", "C")
                      ? "최초 설정 시작"
                      : "클라이언트 연결"
                }
                variant="primary"
                icon={!tiny && <Icon icon={ComputerDesktopIcon} />}
                onClick={() => go("clients")}
              />
            )
          )}
        </HStack>
      }
      toolbar={
        <VStack gap={3}>
          {setup && (
            <>
              <SetupSteps step={1} />
              <Text color="secondary" textWrap="pretty">
                내 초안 · 클라이언트 {clients.length}개 · 현재는 기존 권한이 유지됩니다. 활성화한 뒤에만 아래
                설정이 적용됩니다.
              </Text>
              {outdated.length > 0 && (
                <Banner
                  status="warning"
                  title={"초안에서 다시 확인할 도구 권한 " + outdated.length + "건"}
                  description={
                    <VStack gap={1}>
                      {outdated.slice(0, 5).map((rule) => (
                        <Text key={key(rule.id, rule.tool)} wordBreak="break-word">
                          {title(rule.id)} · {rule.tool}
                        </Text>
                      ))}
                      {outdated.length > 5 && <Text>외 {outdated.length - 5}건</Text>}
                      <Text>
                        연결을 확인한 뒤 새로고침하거나 해당 앱에서 도구를 차단하세요. 모든 앱과 서버를
                        확인해야 활성화할 수 있습니다.
                      </Text>
                    </VStack>
                  }
                />
              )}
            </>
          )}
          {active ? (
            <HStack vAlign="center" wrap="wrap" gap={2} hAlign="between">
              {comparison ? (
                <HStack vAlign="center" gap={2}>
                  <Text weight="semibold">클라이언트 비교</Text>
                  {clients.length > pageSize && (
                    <>
                      <Button
                        label="이전 클라이언트"
                        isIconOnly
                        icon={<Icon icon={ArrowLeftIcon} />}
                        isDisabled={!start}
                        onClick={() => offset(start - pageSize)}
                      />
                      <Detail>
                        {start + 1}–{start + visible.length} / {clients.length}
                      </Detail>
                      <Button
                        label="다음 클라이언트"
                        isIconOnly
                        icon={<Icon icon={ArrowRightIcon} />}
                        isDisabled={start + pageSize >= clients.length}
                        onClick={() => offset(start + pageSize)}
                      />
                    </>
                  )}
                </HStack>
              ) : clients.length === 1 ? (
                <Text weight="semibold" wordBreak="break-word">
                  {active.name}
                </Text>
              ) : showTabs ? (
                <SegmentedControl
                  label="클라이언트 선택"
                  value={active.id}
                  onChange={select}
                  layout={mobile ? "fill" : "hug"}
                >
                  {clients.map((c) => (
                    <SegmentedControlItem
                      key={c.id}
                      value={c.id}
                      label={c.name}
                      icon={mobile ? undefined : <Icon icon={ComputerDesktopIcon} size="sm" />}
                    />
                  ))}
                </SegmentedControl>
              ) : (
                <Pick
                  label="클라이언트 선택"
                  hidden
                  value={active.id}
                  width={tiny ? "100%" : 240}
                  options={clients.map((c) => ({ value: c.id, label: c.name }))}
                  change={select}
                />
              )}
              {!mobile && clients.length > 1 && (
                <Button
                  variant="ghost"
                  label={comparison ? "개별 보기" : "전체 비교"}
                  icon={<Icon icon={comparison ? ArrowLeftIcon : TableCellsIcon} />}
                  onClick={() => {
                    compare(!comparison);
                    offset(0);
                  }}
                />
              )}
            </HStack>
          ) : (
            <Banner
              status="info"
              title={
                revision
                  ? "등록된 클라이언트가 없어 모든 실행이 차단됩니다."
                  : "아직 클라이언트별 제한을 설정하지 않았습니다."
              }
              description={
                !revision &&
                (manage && writable && can(actor.grants, "clients", "C")
                  ? "현재는 기본 권한을 사용합니다. 최초 설정에서 여러 앱의 도구 권한을 준비한 뒤 한 번에 활성화하세요."
                  : "현재 기본 권한을 사용합니다. 클라이언트별 제한 설정은 관리자에게 요청하세요.")
              }
            />
          )}
          {server && (
            <HStack gap={2} vAlign="center" wrap="wrap">
              <Text weight="medium" wordBreak="break-word">
                {sources.length ? sources[0].prefix + " 서버만 표시 중" : "선택한 서버를 찾을 수 없습니다."}
              </Text>
              <Button
                variant="ghost"
                size="sm"
                label="전체 서버 보기"
                onClick={() => {
                  search("");
                  go("tools", { client });
                }}
              />
            </HStack>
          )}
          <HStack gap={2} vAlign="center" hAlign="between" wrap="wrap">
            <VStack maxWidth="100%">
              <Detail>
                {actor.organization ?? "내 계정"} ·{" "}
                {comparison ? "클라이언트 " + clients.length + "개" : (active?.clientId ?? "연결된 도구")}
                {(needle ? " · 검색 결과 " : " · ") +
                  "서버 " +
                  groups.length +
                  "개 · " +
                  summary(tools) +
                  (writable ? "" : " · 조회 전용")}
              </Detail>
            </VStack>
            {allGroups.length > 0 && (
              <TextInput
                label="서버·도구 검색"
                isLabelHidden
                type="search"
                placeholder="서버·도구 검색"
                startIcon="search"
                size="sm"
                width={tiny ? "100%" : 215}
                hasClear
                value={query}
                onChange={(text) => {
                  search(text);
                  if (needle && folded[panel]?.length) fold({ ...folded, [panel]: [] });
                }}
              />
            )}
            {connection === "connected" && (
              <McpConnection
                mode={connection}
                destination="/tools"
                selection={{ client, server }}
                busy={busy || !!changes.size}
                run={run}
              />
            )}
            {groups.length > 1 && (
              <Button
                variant="ghost"
                size="sm"
                label={open.length ? "모두 접기" : "모두 펼치기"}
                onClick={() => fold({ ...folded, [panel]: open.length ? groups.map((g) => g.id) : [] })}
              />
            )}
          </HStack>
          {connection === "disabled" && allGroups.some((g) => g.state === "disconnected") && (
            <Banner
              status="info"
              title="위임 서버를 조회할 수 없습니다."
              description="게이트웨이 관리자가 웹 콘솔용 MCP OAuth 연결을 설정해야 합니다."
            />
          )}
          {connection === "disconnected" && (
            <Banner
              status="info"
              title="위임 서버를 보려면 MCP 연결이 필요합니다."
              endContent={
                <McpConnection
                  mode={connection}
                  destination="/tools"
                  selection={{ client, server }}
                  busy={busy || !!changes.size}
                  run={run}
                />
              }
            />
          )}
          {test && (
            <Banner
              status="info"
              title={"저장된 권한 확인 · " + test}
              description="실제 도구는 실행하지 않았습니다."
              isDismissable
              dismissLabel="닫기"
              onDismiss={() => report("")}
            />
          )}
        </VStack>
      }
      footer={
        setup ? (
          <HStack gap={2} wrap="wrap" hAlign="between" vAlign="center">
            {changes.size ? (
              <HStack gap={2} vAlign="center" wrap="wrap">
                <Text color="accent" weight="medium">
                  미저장 {changes.size}건
                </Text>
                <Button
                  variant="ghost"
                  label="되돌리기"
                  isDisabled={busy}
                  onClick={() => update(new Map())}
                />
              </HStack>
            ) : (
              <Detail>활성화 전에 모든 앱의 설정을 함께 검토합니다.</Detail>
            )}
            {setupActions}
          </HStack>
        ) : changes.size ? (
          <Pending changes={details} review={() => showReview(true)} reset={() => update(new Map())} />
        ) : (
          <Detail>
            승인 필요로 설정한 도구는 실행 승인 메뉴에서 한 번씩 허용합니다. 차단한 도구는 목록에 표시되지
            않으며 직접 호출도 거부됩니다.
          </Detail>
        )
      }
    >
      {needle && !groups.length && (
        <EmptyState title="검색 결과가 없습니다." description="서버 이름 또는 도구 이름을 확인하세요." />
      )}
      {allGroups.length === 0 && (
        <EmptyState
          title="사용 가능한 도구가 없습니다."
          description="기본 권한과 MCP 서버 연결을 확인하세요."
          actions={
            <HStack gap={2} wrap="wrap">
              {can(actor.grants, "permissions") && (
                <Button label="기본 권한 보기" onClick={() => go("permissions")} />
              )}
              {can(actor.grants, "servers") && <Button label="MCP 서버 보기" onClick={() => go("servers")} />}
            </HStack>
          }
        />
      )}
      <VStack paddingInline={tiny ? 2 : 4} paddingBlock={3} gap={1}>
        <CollapsibleGroup
          type="multiple"
          value={open}
          density="compact"
          chevronPosition="start"
          onChange={(ids) => {
            if (Array.isArray(ids))
              fold({ ...folded, [panel]: groups.filter((g) => !ids.includes(g.id)).map((g) => g.id) });
          }}
        >
          {groups.map((g) => {
            const changed = entries.filter(
              (item) => visible.some((c) => c.id === item.id) && g.tools.some((t) => t.name === item.tool),
            ).length;
            return (
              <Collapsible
                key={g.id}
                value={g.id}
                trigger={
                  <HStack vAlign="center" gap={2} width="100%" wrap="wrap">
                    <Icon
                      icon={g.kind === "personal" ? GlobeAsiaAustraliaIcon : ServerStackIcon}
                      color={g.kind === "personal" ? "purple" : "blue"}
                    />
                    <Text weight="bold" wordBreak="break-word">
                      {g.prefix}
                    </Text>
                    {!tiny && <Detail>{kinds[g.kind]}</Detail>}
                    {g.state !== "ready" && (
                      <Detail>{g.state === "unavailable" ? "연결 확인 필요" : "MCP 연결 필요"}</Detail>
                    )}
                    <StackItem size="fill" />
                    {changed > 0 && (
                      <Text type="supporting" color="accent">
                        변경 {changed}
                      </Text>
                    )}
                    <Detail>{summary(g.tools)}</Detail>
                  </HStack>
                }
              >
                {rows(g)}
              </Collapsible>
            );
          })}
        </CollapsibleGroup>
      </VStack>
    </PageFrame>
  );
}
