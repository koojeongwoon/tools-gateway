import { useState } from "react";
import { VStack, HStack, StackItem } from "@astryxdesign/core/Layout";
import { Text } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { TextInput } from "@astryxdesign/core/TextInput";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Banner } from "@astryxdesign/core/Banner";
import { List, ListItem } from "@astryxdesign/core/List";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { PencilSquareIcon, PlusIcon, TrashIcon, ArrowRightIcon } from "@heroicons/react/24/outline";
import { can, type Client, type Workspace } from "../domain/gatewayPermissions";
import { Detail, Loading, McpAddress, PageFrame } from "./parts";
import { api, useData, type PageProps } from "./api";

export function Clients(props: PageProps) {
  const state = useData<Workspace>("access/clients");
  return state.data ? <Manager {...props} data={state.data} reload={state.reload} /> : <Loading {...state} />;
}
const blank = { name: "", clientId: "", id: "" };
function Manager({ data, actor, busy, dirty, go, run, reload }: PageProps & { data: Workspace; reload(): void }) {
  const [draft, edit] = useState<Client>();
  const [deleting, remove] = useState<Client>();
  const [confirm, acknowledge] = useState(false);
  const first = data.revision === null;
  const { grants, organization } = actor;
  const scope = organization ? "조직 " + organization : "내 계정";
  const canAdd = can(grants, "clients", "C") && (!first || can(grants, "tools", "U"));
  const unseen = data.seen.filter((item) => data.clients.every((c) => c.clientId !== item.clientId));
  function begin(value?: Client) {
    edit(value);
    acknowledge(false);
    dirty(false);
  }
  function submit(value: Client) {
    const name = value.name.trim();
    const revision = data.revision;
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
            activate: first && confirm,
          });
          if (can(grants, "tools")) return { menu: "tools", client: created.id };
        },
        name +
          " 등록을 완료했습니다." +
          (can(grants, "tools", "U") ? " 허용할 도구를 선택하세요." : " 도구를 허용하려면 관리자에게 요청하세요."),
      );
    }
  }
  if (draft) {
    const id = draft.clientId.trim();
    const valid = /^[\x21-\x7e]{1,256}$/.test(id);
    return (
      <PageFrame
        narrow
        title={draft.id ? "클라이언트 이름 수정" : "클라이언트 등록"}
        subtitle={scope + " · IAM에서 발급한 OAuth 클라이언트 ID가 같은 연결은 하나의 정책을 사용합니다."}
        footer={
          <HStack hAlign="end" gap={2}>
            <Button label="취소" isDisabled={busy} onClick={() => begin()} />
            <Button
              variant="primary"
              isLoading={busy}
              label={draft.id ? "저장" : first ? "정책을 켜고 등록" : "등록"}
              isDisabled={!valid || !draft.name.trim() || draft.name.trim().length > 64 || (first && !confirm)}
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
              id && !valid
                ? { type: "error", message: "공백 없이 영문, 숫자, 기호로 256자 이내로 입력하세요." }
                : undefined
            }
            onChange={(clientId) => {
              edit({ ...draft, clientId });
              dirty(true);
            }}
          />
          {first && (
            <>
              <Banner
                status="warning"
                title={scope + "에 클라이언트별 제한이 시작됩니다."}
                description="등록되지 않은 클라이언트는 도구를 조회하거나 실행할 수 없습니다. 등록한 클라이언트도 개별 도구를 허용할 때까지 모두 차단됩니다."
              />
              <CheckboxInput
                label="현재 연결에 미치는 영향을 확인했습니다."
                value={confirm}
                onChange={acknowledge}
              />
            </>
          )}
        </VStack>
      </PageFrame>
    );
  }
  return (
    <PageFrame
      title="클라이언트"
      subtitle={
        scope + (first ? " · 기존 기본 권한이 적용 중입니다." : " · 등록되지 않은 클라이언트는 차단됩니다.")
      }
      toolbar={<McpAddress />}
      action={
        canAdd && (
          <Button
            variant="primary"
            label="클라이언트 등록"
            icon={<Icon icon={PlusIcon} />}
            onClick={() => begin(blank)}
          />
        )
      }
    >
      {!data.clients.length && (
        <EmptyState
          title="등록된 클라이언트가 없습니다."
          description={
            first
              ? canAdd
                ? "최근 연결에서 선택하거나 OAuth 클라이언트 ID로 등록하세요. 첫 등록부터 미등록 클라이언트는 차단됩니다."
                : "첫 등록에는 클라이언트 생성 권한과 도구 실행 권한 수정 권한이 필요합니다."
              : "현재 모든 클라이언트의 도구 실행이 차단되어 있습니다."
          }
        />
      )}
      <List hasDividers>
        {data.clients.map((c) => (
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
                  </VStack>
                </StackItem>
                <HStack gap={1} vAlign="center">
                  {can(grants, "tools") && (
                    <Button
                      label="도구 권한"
                      variant="ghost"
                      icon={<Icon icon={ArrowRightIcon} />}
                      onClick={() => go("tools", { client: c.id })}
                    />
                  )}
                  {can(grants, "clients", "U") && (
                    <Button
                      label={c.name + " 이름 수정"}
                      isIconOnly
                      variant="ghost"
                      icon={<Icon icon={PencilSquareIcon} />}
                      onClick={() => begin(c)}
                    />
                  )}
                  {can(grants, "clients", "D") && (
                    <Button
                      label={c.name + " 삭제"}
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
            <Text weight="semibold">최근 30일 동안 연결한 미등록 클라이언트</Text>
            <Button size="sm" label="최근 연결 새로고침" isDisabled={busy} onClick={reload} />
          </HStack>
          <Detail>
            앱에서 도구 목록을 불러온 뒤 새로고침하세요. 목록에서 등록을 누르면 OAuth 클라이언트 ID가 채워집니다.
          </Detail>
          {!unseen.length && <Detail>확인된 연결이 없습니다.</Detail>}
          <List hasDividers>
            {unseen.map((c) => (
              <ListItem
                key={c.clientId}
                label={<Text wordBreak="break-word">{c.clientId}</Text>}
                description={new Date(c.lastSeen).toLocaleString("ko-KR")}
                endContent={<Button label="등록" onClick={() => begin({ ...blank, clientId: c.clientId })} />}
              />
            ))}
          </List>
        </VStack>
      )}
      <AlertDialog
        isOpen={!!deleting}
        title={(deleting?.name ?? "") + " 연결 정책을 삭제할까요?"}
        description="이 클라이언트에 부여한 권한을 모두 회수합니다. 마지막 항목을 삭제해도 미등록 클라이언트는 계속 차단됩니다."
        actionLabel="삭제"
        cancelLabel="취소"
        onOpenChange={(open) => {
          if (!open) remove(undefined);
        }}
        onAction={() => {
          if (deleting)
            run(async () => {
              await api("access/clients/" + deleting.id, "DELETE", { revision: data.revision });
            }, "클라이언트의 도구 권한을 회수했습니다.");
        }}
      />
    </PageFrame>
  );
}
