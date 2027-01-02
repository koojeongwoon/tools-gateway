import { useState } from "react";
import { VStack, HStack, StackItem } from "@astryxdesign/core/Layout";
import { Text } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { TextInput } from "@astryxdesign/core/TextInput";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { List, ListItem } from "@astryxdesign/core/List";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { PencilSquareIcon, PlusIcon, TrashIcon, ArrowRightIcon } from "@heroicons/react/24/outline";
import { can, canPrepareClients, type Client, type Workspace } from "../domain/gatewayPermissions";
import { SetupSteps, grantSummary } from "./ClientSetup";
import { Detail, Loading, McpAddress, PageFrame } from "./parts";
import { api, useData, type PageProps } from "./api";

export function Clients(props: PageProps) {
  const state = useData<Workspace>("access/clients");
  return state.data ? <Manager {...props} data={state.data} reload={state.reload} /> : <Loading {...state} />;
}
const blank = { name: "", clientId: "", id: "" };
function Manager({
  data,
  actor,
  busy,
  dirty,
  go,
  run,
  reload,
}: PageProps & { data: Workspace; reload(): void }) {
  const [draft, edit] = useState<Client>();
  const [deleting, remove] = useState<Client>();
  const [discard, setDiscard] = useState(false);
  const [picks, pick] = useState(new Map<string, string>());
  const first = data.revision === null;
  const { grants, organization } = actor;
  const scope = organization ? "조직 " + organization : "내 계정";
  const canAdd = first ? canPrepareClients(grants) : can(grants, "clients", "C");
  const { setup } = data;
  const clients = setup?.clients ?? data.clients;
  const unseen = data.seen.filter((item) => clients.every((c) => c.clientId !== item.clientId));
  const picking = picks.size > 0;
  const additions = Array.from(picks, ([clientId, name]) => ({ id: "", clientId, name: name.trim() }));
  const names = [...clients, ...additions].map((c) => c.name);
  function choose(clientId: string, name?: string) {
    const next = new Map(picks);
    if (name === undefined) next.delete(clientId);
    else next.set(clientId, name);
    pick(next);
    dirty(next.size > 0);
  }
  function nameError(name: string, duplicate = names.filter((n) => n === name.trim()).length > 1) {
    if (!name.trim() || name.trim().length > 64) return "표시 이름을 1~64자로 입력하세요.";
    if (/\p{C}/u.test(name.trim())) return "표시 이름에서 제어 문자를 지워 주세요.";
    if (duplicate) return "다른 앱과 구별할 이름을 입력하세요.";
  }
  function begin(value?: Client) {
    edit(value);
    dirty(false);
  }
  function saveClients(items: Client[], message: string) {
    run(async () => {
      await api("access/setup/clients", "PUT", {
        revision: setup?.revision ?? null,
        clients: items.map(({ name, clientId }) => ({ name, clientId })),
      });
    }, message);
  }
  function submit(value: Client) {
    const name = value.name.trim();
    const revision = data.revision;
    if (first) {
      const added = { ...value, name, clientId: value.clientId.trim() };
      return saveClients(
        value.id ? clients.map((c) => (c.id === value.id ? added : c)) : [...clients, added],
        value.id ? "초안의 표시 이름을 저장했습니다." : "초안에 추가했습니다. 기존 권한은 그대로 유지됩니다.",
      );
    }
    if (value.id) {
      run(async () => {
        await api("access/clients/" + value.id, "PUT", { revision, name });
      }, "클라이언트 이름을 변경했습니다.");
    } else {
      run(
        async () => {
          const created = await api<{ id: string }>("access/clients", "POST", {
            revision,
            name,
            clientId: value.clientId.trim(),
            activate: false,
          });
          if (can(grants, "tools")) return { menu: "tools", client: created.id };
        },
        name +
          " 등록을 완료했습니다." +
          (can(grants, "tools", "U")
            ? " 허용할 도구를 선택하세요."
            : " 도구를 허용하려면 관리자에게 요청하세요."),
      );
    }
  }
  if (draft) {
    const id = draft.clientId.trim();
    const valid = /^[\x21-\x7e]{1,256}$/.test(id);
    const duplicate = clients.some((c) => c.id !== draft.id && c.clientId === id);
    const error = nameError(
      draft.name,
      clients.some((c) => c.id !== draft.id && c.name === draft.name.trim()),
    );
    return (
      <PageFrame
        narrow
        title={draft.id ? "클라이언트 이름 수정" : first ? "클라이언트 추가" : "클라이언트 등록"}
        subtitle={
          scope +
          (first
            ? " · 초안에 저장해도 활성화 전까지 기존 권한이 유지됩니다."
            : " · OAuth 클라이언트 ID가 같은 연결은 하나의 정책을 사용합니다.")
        }
        footer={
          <HStack hAlign="end" gap={2}>
            <Button label="취소" isDisabled={busy} onClick={() => begin()} />
            <Button
              variant="primary"
              isLoading={busy}
              label={draft.id ? "저장" : first ? "초안에 추가" : "등록"}
              isDisabled={!valid || duplicate || !!error}
              onClick={() => submit(draft)}
            />
          </HStack>
        }
      >
        <VStack padding={4} gap={4}>
          <TextInput
            label="표시 이름"
            value={draft.name}
            isRequired
            width="100%"
            hasAutoFocus
            status={draft.name && error ? { type: "error", message: error } : undefined}
            onChange={(name) => {
              edit({ ...draft, name });
              dirty(true);
            }}
          />
          <TextInput
            label="OAuth 클라이언트 ID"
            value={draft.clientId}
            isRequired
            width="100%"
            description="토큰의 client_id 값입니다. 토큰 원문이나 시크릿을 입력하지 마세요."
            isReadOnly={!!draft.id}
            autoComplete="off"
            status={
              duplicate
                ? { type: "error", message: "이미 추가한 OAuth 클라이언트 ID입니다." }
                : id && !valid
                  ? { type: "error", message: "공백 없이 영문, 숫자, 기호로 256자 이내로 입력하세요." }
                  : undefined
            }
            onChange={(clientId) => {
              edit({ ...draft, clientId });
              dirty(true);
            }}
          />
          {first && <Detail>같은 OAuth 클라이언트 ID를 쓰는 여러 기기에는 같은 권한이 적용됩니다.</Detail>}
        </VStack>
      </PageFrame>
    );
  }
  const selectionActions = picking && (
    <HStack gap={2} hAlign="end" wrap="wrap">
      <Button
        label="선택 취소"
        isDisabled={busy}
        onClick={() => {
          pick(new Map());
          dirty(false);
        }}
      />
      <Button
        variant="primary"
        label={picks.size + "개 초안에 추가"}
        isLoading={busy}
        isDisabled={additions.some((c) => !!nameError(c.name))}
        onClick={() =>
          saveClients([...clients, ...additions], "초안에 클라이언트 " + picks.size + "개를 추가했습니다.")
        }
      />
    </HStack>
  );
  return (
    <PageFrame
      title="클라이언트"
      subtitle={
        scope +
        (first
          ? " · 현재 기본 권한을 사용합니다. 최종 활성화 전까지 기존 권한이 유지됩니다."
          : " · 클라이언트별 권한 적용 중 · 미등록 클라이언트는 차단됩니다.")
      }
      toolbar={
        <VStack gap={3}>
          {first && canAdd && <SetupSteps step={0} />}
          <McpAddress />
        </VStack>
      }
      action={
        canAdd && (
          <HStack gap={2} wrap="wrap">
            <Button
              variant={setup ? "secondary" : "primary"}
              label={first ? "직접 추가" : "클라이언트 등록"}
              icon={<Icon icon={PlusIcon} />}
              isDisabled={busy || picking || clients.length >= 64}
              onClick={() => begin(blank)}
            />
            {setup && (
              <Button
                variant="primary"
                label="도구 권한 설정"
                isDisabled={busy || picking}
                onClick={() => go("tools", { client: clients[0].id })}
              />
            )}
          </HStack>
        )
      }
    >
      {setup && (
        <VStack paddingInline={4} paddingBlockStart={3} gap={1}>
          <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
            <Text weight="bold">내 초안 · 클라이언트 {clients.length}개</Text>
            <Button
              size="sm"
              variant="ghost"
              label="초안 삭제"
              isDisabled={busy || picking}
              onClick={() => setDiscard(true)}
            />
          </HStack>
          <Detail>초안은 저장되어 있습니다. 앱을 더 추가하거나 도구 권한을 설정하세요.</Detail>
        </VStack>
      )}
      {!clients.length && !(first && canAdd && unseen.length) && (
        <EmptyState
          title={first && canAdd ? "사용할 클라이언트를 초안에 추가하세요." : "등록된 클라이언트가 없습니다."}
          description={
            first
              ? canAdd
                ? "최근 연결에서 선택하거나 OAuth 클라이언트 ID를 직접 입력할 수 있습니다."
                : "최초 설정에는 클라이언트 생성 권한과 도구 실행 권한 수정 권한이 필요합니다."
              : "현재 모든 클라이언트의 도구 실행이 차단되어 있습니다."
          }
        />
      )}
      <List hasDividers>
        {clients.map((c) => (
          <ListItem
            key={c.id}
            label={
              <HStack wrap="wrap" gap={2} vAlign="center">
                <StackItem size="fill">
                  <VStack gap={1}>
                    <Text weight="semibold" wordBreak="break-word">
                      {c.name}
                    </Text>
                    <Detail>{c.clientId}</Detail>
                    {setup && <Detail>{grantSummary(setup.rules.filter((r) => r.id === c.id))}</Detail>}
                  </VStack>
                </StackItem>
                <HStack gap={1} vAlign="center">
                  {can(grants, "tools") && (
                    <Button
                      label="도구 권한"
                      isDisabled={busy || picking}
                      variant="ghost"
                      icon={<Icon icon={ArrowRightIcon} />}
                      onClick={() => go("tools", { client: c.id })}
                    />
                  )}
                  {(setup || can(grants, "clients", "U")) && (
                    <Button
                      label={c.name + " 이름 수정"}
                      isDisabled={busy || picking}
                      isIconOnly
                      variant="ghost"
                      icon={<Icon icon={PencilSquareIcon} />}
                      onClick={() => begin(c)}
                    />
                  )}
                  {(setup || can(grants, "clients", "D")) && (
                    <Button
                      label={c.name + (setup ? " 초안에서 제외" : " 삭제")}
                      isDisabled={busy || picking}
                      isIconOnly
                      variant="ghost"
                      icon={<Icon icon={TrashIcon} />}
                      onClick={() => remove(c)}
                    />
                  )}
                </HStack>
              </HStack>
            }
          />
        ))}
      </List>
      {canAdd && (
        <VStack padding={4} gap={2}>
          <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
            <Text weight="semibold">
              {first ? "최근 연결 · 30일" : "최근 30일 동안 연결한 미등록 클라이언트"}
            </Text>
            {picking && unseen.length > 6 ? (
              selectionActions
            ) : (
              <Button size="sm" label="최근 연결 새로고침" isDisabled={busy || picking} onClick={reload} />
            )}
          </HStack>
          <Detail>
            {first && unseen.length
              ? "사용할 앱을 모두 선택하고 표시 이름을 확인하세요. 목록에 없는 앱은 직접 추가할 수 있습니다."
              : "앱에서 도구 목록을 불러온 뒤 최근 연결을 새로고침하세요."}
          </Detail>
          {!unseen.length && (
            <Detail>
              {setup && data.seen.length
                ? "최근 연결한 앱이 모두 초안에 있습니다."
                : "확인된 연결이 없습니다."}
            </Detail>
          )}
          <List hasDividers>
            {unseen.map((c) =>
              first ? (
                <ListItem
                  key={c.clientId}
                  label={
                    <HStack gap={3} vAlign="start">
                      <CheckboxInput
                        label={c.clientId + " 선택"}
                        isLabelHidden
                        value={picks.has(c.clientId)}
                        isDisabled={busy || (!picks.has(c.clientId) && names.length >= 64)}
                        onChange={(checked) =>
                          choose(c.clientId, checked ? c.clientId.slice(0, 64) : undefined)
                        }
                      />
                      <StackItem size="fill">
                        <VStack gap={1}>
                          <Text wordBreak="break-word">{c.clientId}</Text>
                          <Detail>{new Date(c.lastSeen).toLocaleString("ko-KR")}</Detail>
                          {picks.has(c.clientId) && (
                            <TextInput
                              label={c.clientId + " 표시 이름"}
                              isLabelHidden
                              placeholder="표시 이름"
                              width="100%"
                              value={picks.get(c.clientId)!}
                              isDisabled={busy}
                              autoComplete="off"
                              status={
                                nameError(picks.get(c.clientId)!)
                                  ? { type: "error", message: nameError(picks.get(c.clientId)!) }
                                  : undefined
                              }
                              onChange={(name) => choose(c.clientId, name)}
                            />
                          )}
                        </VStack>
                      </StackItem>
                    </HStack>
                  }
                />
              ) : (
                <ListItem
                  key={c.clientId}
                  label={<Text wordBreak="break-word">{c.clientId}</Text>}
                  description={new Date(c.lastSeen).toLocaleString("ko-KR")}
                  endContent={
                    <Button
                      label="등록"
                      isDisabled={busy || clients.length >= 64}
                      onClick={() => begin({ ...blank, clientId: c.clientId })}
                    />
                  }
                />
              ),
            )}
          </List>
          {selectionActions}
        </VStack>
      )}
      <AlertDialog
        isOpen={!!deleting || discard}
        title={
          discard
            ? "최초 설정 초안을 삭제할까요?"
            : (deleting?.name ?? "") + (setup ? " 앱을 초안에서 제외할까요?" : " 연결 정책을 삭제할까요?")
        }
        description={
          setup
            ? (discard
                ? "초안의 모든 앱과 도구 설정이 삭제됩니다."
                : "이 앱에 준비한 도구 권한이 삭제됩니다.") + " 현재 사용 중인 권한에는 영향이 없습니다."
            : "이 클라이언트에 부여한 권한을 모두 회수합니다. 마지막 항목을 삭제해도 미등록 클라이언트는 계속 차단됩니다."
        }
        actionLabel={setup && !discard ? "제외" : "삭제"}
        cancelLabel="취소"
        onOpenChange={(open) => {
          if (!open) {
            remove(undefined);
            setDiscard(false);
          }
        }}
        onAction={() => {
          if (discard) saveClients([], "초안을 삭제했습니다. 기존 권한은 유지됩니다.");
          else if (deleting && setup)
            saveClients(
              clients.filter((c) => c.id !== deleting.id),
              "초안에서 제외했습니다.",
            );
          else if (deleting)
            run(async () => {
              await api("access/clients/" + deleting.id, "DELETE", { revision: data.revision });
            }, "클라이언트의 도구 권한을 회수했습니다.");
        }}
      />
    </PageFrame>
  );
}
