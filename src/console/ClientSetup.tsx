import { useState } from "react";
import { Step, Stepper } from "@astryxdesign/core/Stepper";
import { VStack, HStack, StackItem } from "@astryxdesign/core/Layout";
import { Button } from "@astryxdesign/core/Button";
import { Text } from "@astryxdesign/core/Text";
import { Banner } from "@astryxdesign/core/Banner";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { List, ListItem } from "@astryxdesign/core/List";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { modes, type GrantChange, type Workspace } from "../domain/gatewayPermissions";
import { api, ResponseError, useData, type PageProps } from "./api";
import { Detail, Loading, PageFrame } from "./parts";

export function SetupSteps({ step }: { step: 0 | 1 | 2 }) {
  return (
    <Stepper
      activeStep={step}
      label="클라이언트별 권한 최초 설정"
      indicatorPosition="on-track"
      density="compact"
      horizontalOptions={{ minimumStepWidth: 120, collapsedVariant: "withLabel" }}
    >
      <Step step={0} label="클라이언트 추가" />
      <Step step={1} label="도구 권한 설정" />
      <Step step={2} label="검토 및 활성화" />
    </Stepper>
  );
}

export function grantSummary(rules: GrantChange[]) {
  const allow = rules.filter((rule) => rule.mode === "allow").length;
  return "허용 " + allow + "개 · 승인 필요 " + (rules.length - allow) + "개";
}

function ServerGrants({ rules }: { rules: GrantChange[] }) {
  const groups = new Map<string, GrantChange[]>();
  for (const rule of rules) {
    const prefix = rule.tool.split(".", 1)[0]!;
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix)!.push(rule);
  }
  return Array.from(groups, ([prefix, items]) => (
    <VStack key={prefix} gap={1} paddingInlineStart={3}>
      <Text weight="semibold" wordBreak="break-word">
        {prefix}
      </Text>
      {items.map((rule) => (
        <HStack key={rule.tool} gap={2} vAlign="center" paddingInlineStart={3}>
          <StackItem size="fill">
            <Text wordBreak="break-word">{rule.tool}</Text>
          </StackItem>
          <Text color={rule.mode === "ask" ? "secondary" : "accent"} weight="medium" textWrap="nowrap">
            {modes[rule.mode]}
          </Text>
        </HStack>
      ))}
    </VStack>
  ));
}

// The review always reads the complete saved setup, independent of search,
// server filters, the current client tab or the comparison page in the editor.
export function SetupReview({
  expected,
  back,
  actor,
  busy,
  run,
  go,
  selection,
}: PageProps & { expected: string; back(): void }) {
  const state = useData<Workspace>("access/clients");
  const [confirmed, confirm] = useState(false);
  if (!state.data) return <Loading {...state} />;
  const { setup, seen } = state.data;
  if (!setup || setup.revision !== expected) {
    return (
      <PageFrame title="활성화 검토">
        <EmptyState
          title="설정이 변경되었습니다."
          description="다른 화면에서 초안을 수정했거나 이미 활성화했습니다. 최신 설정을 확인하세요."
          actions={<Button label="최신 설정 보기" onClick={back} />}
        />
      </PageFrame>
    );
  }
  const { revision, clients, rules } = setup;
  const excluded = seen
    .filter((c) => !clients.some((item) => item.clientId === c.clientId))
    .map((c) => c.clientId);
  const rows = clients.map((client) => ({ client, items: rules.filter((r) => r.id === client.id) }));
  const blocked = rows.filter(({ items }) => !items.length).map(({ client }) => client.name);
  const scope = actor.organization ? "조직 " + actor.organization : "내 계정";
  function activate() {
    if (!confirmed || busy) return;
    run(
      async () => {
        try {
          await api("access/setup/activate", "POST", {
            revision,
            activate: true,
            confirmBlocked: blocked.length > 0,
            excluded,
          });
        } catch (error) {
          confirm(false);
          if (error instanceof ResponseError && error.status === 409) {
            if (error.key === "setup_catalog_changed") back();
            else state.reload();
          }
          throw error;
        }
        return { menu: "tools", client: selection.client ?? clients[0].id };
      },
      scope +
        "에 클라이언트 " +
        clients.length +
        "개의 권한을 활성화했습니다. 앱에서 도구 목록을 새로고침하세요.",
    );
  }
  return (
    <PageFrame
      title="활성화 검토"
      subtitle={scope + " · 클라이언트 " + clients.length + "개 · " + grantSummary(rules)}
      action={<Button label="권한 수정" onClick={back} isDisabled={busy} />}
      toolbar={
        <VStack gap={3}>
          <SetupSteps step={2} />
          <Text>현재는 기존 권한이 유지됩니다. 활성화하면 아래 앱과 도구에만 선택한 권한이 적용됩니다.</Text>
          {excluded.length > 0 && (
            <Banner
              status="warning"
              title={"최근 연결 중 미등록 앱 " + excluded.length + "개가 차단됩니다."}
              description={<Text wordBreak="break-word">{excluded.join(", ")}</Text>}
              endContent={
                <Button size="sm" label="앱 추가" isDisabled={busy} onClick={() => go("clients")} />
              }
            />
          )}
          {blocked.length > 0 && (
            <Banner
              status="warning"
              title={"도구가 모두 차단되는 앱 " + blocked.length + "개"}
              description={<Text wordBreak="break-word">{blocked.join(", ")}</Text>}
            />
          )}
        </VStack>
      }
      footer={
        <VStack gap={3}>
          <CheckboxInput
            label={
              blocked.length
                ? "미등록 앱과 권한을 선택하지 않은 앱에서는 도구를 사용할 수 없음을 확인했습니다."
                : "미등록 앱과 선택하지 않은 도구가 차단되는 것을 확인했습니다."
            }
            value={confirmed}
            isDisabled={busy}
            onChange={confirm}
          />
          <HStack gap={2} hAlign="end" wrap="wrap">
            <Button label="초안으로 남기기" isDisabled={busy} onClick={() => go("clients")} />
            <Button
              variant="primary"
              label={clients.length + "개 클라이언트 활성화"}
              isDisabled={!confirmed}
              isLoading={busy}
              onClick={activate}
            />
          </HStack>
        </VStack>
      }
    >
      <List hasDividers>
        {rows.map(({ client, items }) => (
          <ListItem
            key={client.id}
            label={
              <VStack gap={2}>
                <HStack gap={2} wrap="wrap" vAlign="center">
                  <StackItem size="fill">
                    <VStack gap={0.5}>
                      <Text weight="bold" wordBreak="break-word">
                        {client.name}
                      </Text>
                      <Detail>{client.clientId}</Detail>
                    </VStack>
                  </StackItem>
                  <Text weight="medium">{items.length ? grantSummary(items) : "모두 차단"}</Text>
                </HStack>
                <ServerGrants rules={items} />
              </VStack>
            }
          />
        ))}
      </List>
    </PageFrame>
  );
}
