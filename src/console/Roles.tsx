import { useState } from "react";
import { HStack, VStack } from "@astryxdesign/core/Layout";
import { Table, TableHeader, TableRow, TableBody, TableCell, TableHeaderCell } from "@astryxdesign/core/Table";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Text } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { LockClosedIcon } from "@heroicons/react/24/outline";
import {
  maximum,
  roleNames,
  ops,
  menus,
  labels,
  normalize,
  verbs,
  type Role,
  type RolePolicy,
  type Grants,
  type Menu as Page,
  type Verb,
} from "../domain/gatewayPermissions";
import { Detail, PageFrame, Pick, Pending, Review, opt, Loading } from "./parts";
import { api, useData, type PageProps } from "./api";

function scope(role: Role, menu: Page) {
  if (menu === "roles") return "테넌트";
  if (menu === "enterprise") return "조직";
  if (["tools", "clients", "changes"].includes(menu) && ["member", "manager"].includes(role)) return "소속 조직";
  if (["tasks", "catalog", "elicitation"].includes(menu) && role === "admin") return "공용 · 본인";
  return "본인";
}
function summarize(flags = "") {
  return (
    ops
      .filter((op) => flags.includes(op))
      .map((op) => verbs[op])
      .join(" · ") || "숨김"
  );
}
function toggle(role: Role, p: Page, draft: Grants, op: Verb) {
  const current = draft[p] ?? "";
  const next = current.includes(op) ? current.replace(op, "") : current + op;
  return { ...draft, [p]: normalize(role, p, next) };
}
export function Roles({ target, choose, ...props }: PageProps & { target: Role; choose(role: Role): void }) {
  const state = useData<RolePolicy[]>("access/roles");
  if (!state.data) return <Loading {...state} />;
  const policy = state.data.find((entry) => entry.role === target)!;
  function setTarget(role: Role) {
    if (props.busy) return;
    props.dirty(false);
    choose(role);
  }
  return <RoleEditor {...props} key={target} policy={policy} setTarget={setTarget} />;
}
function RoleEditor({
  policy,
  setTarget,
  dirty,
  busy,
  run,
}: PageProps & { policy: RolePolicy; setTarget(role: Role): void }) {
  const { role: target, grants: before } = policy;
  function save(grants: Grants) {
    run(async () => {
      await api("access/roles", "PUT", { role: target, revision: policy.revision, grants });
    }, roleNames[target] + "의 메뉴 권한을 저장했습니다.");
  }
  const [draft, edit] = useState<Grants>(before);
  const [review, showReview] = useState(false);
  const [next, request] = useState<Role | null>(null);
  const narrow = useMediaQuery("(max-width: 35em)");
  const list = menus.filter((p) => maximum[target][p]);
  const changes = list
    .filter((p) => (before[p] ?? "") !== (draft[p] ?? ""))
    .map((p) => ({
      title: labels[p] + " · " + scope(target, p),
      key: p,
      before: summarize(before[p]),
      after: summarize(draft[p]),
      sensitive: !draft[p] || ops.some((op) => op !== "R" && draft[p]?.includes(op) && !before[p]?.includes(op)),
    }));
  function update(g: Grants) {
    edit(g);
    dirty(list.some((p) => (before[p] ?? "") !== (g[p] ?? "")));
  }
  function cell(p: Page, op: Verb) {
    if (!maximum[target][p]?.includes(op)) return <Detail>—</Detail>;
    const enabled = !!draft[p]?.includes(op);
    const locked = p === "roles";
    const needsRead = op !== "R" && !draft[p]?.includes("R");
    return (
      <CheckboxInput
        isLabelHidden
        label={labels[p] + " " + verbs[op]}
        value={enabled}
        isDisabled={locked || needsRead}
        disabledMessage={
          locked
            ? "관리자가 권한 설정에 다시 접근할 수 있도록 유지됩니다."
            : needsRead
              ? "먼저 조회를 켜세요."
              : undefined
        }
        onChange={() => update(toggle(target, p, draft, op))}
      />
    );
  }
  const rowTitle = (p: Page) => (
    <HStack vAlign="center" gap={1}>
      <Text weight="medium" color={draft[p] ? "primary" : "secondary"}>
        {labels[p]}
      </Text>
      {p === "roles" && <Icon icon={LockClosedIcon} color="secondary" size="sm" label="고정" />}
      {!draft[p] && <Detail>숨김</Detail>}
    </HStack>
  );
  if (review)
    return (
      <Review
        changes={changes}
        scope={roleNames[target] + " · 메뉴 권한 변경"}
        busy={busy}
        apply={() => save(draft)}
        back={() => showReview(false)}
      />
    );
  const menuCount = list.filter((p) => draft[p]?.includes("R")).length;
  return (
    <PageFrame
      title="메뉴별 권한"
      subtitle="조회 권한을 끄면 해당 메뉴가 사라지고 생성·수정·삭제도 해제됩니다. 도구 호출 정책은 유지됩니다."
      toolbar={
        <HStack wrap="wrap" gap={3} vAlign="center">
          <HStack gap={2} vAlign="center">
            <Text weight="medium">편집할 역할</Text>
            <Pick
              label="편집할 역할"
              hidden
              options={opt(roleNames)}
              width={148}
              value={target}
              change={(v) => (changes.length ? request(v as Role) : setTarget(v as Role))}
            />
          </HStack>
          <Detail>메뉴 {menuCount}개 허용</Detail>
          {changes.length > 0 && (
            <Button
              variant="primary"
              label={"변경 " + changes.length + "건 검토"}
              onClick={() => showReview(true)}
            />
          )}
        </HStack>
      }
      footer={
        changes.length ? (
          <Pending changes={changes} reset={() => update(before)} review={() => showReview(true)} />
        ) : (
          <Detail>
            — 는 지원하지 않는 작업입니다. 배정한 권한은 서비스 기능이 켜져 있고 소유권 조건을 만족할 때만
            적용됩니다.
          </Detail>
        )
      }
    >
      {narrow ? (
        <List hasDividers>
          {list.map((p) => (
            <ListItem
              key={p}
              label={
                <VStack gap={2}>
                  <HStack hAlign="between" vAlign="center">
                    {rowTitle(p)}
                    <Detail>{scope(target, p)}</Detail>
                  </HStack>
                  <HStack hAlign="between">
                    {ops.map((op) => (
                      <VStack gap={1} hAlign="center" key={op}>
                        <Detail>
                          {op} {verbs[op]}
                        </Detail>
                        {cell(p, op)}
                      </VStack>
                    ))}
                  </HStack>
                </VStack>
              }
            />
          ))}
        </List>
      ) : (
        <Table density="balanced" dividers="rows" hasHover>
          <TableHeader>
            <TableRow isHeaderRow>
              <TableHeaderCell scope="col">메뉴</TableHeaderCell>
              <TableHeaderCell scope="col">범위</TableHeaderCell>
              {ops.map((op) => (
                <TableHeaderCell key={op} scope="col">
                  <HStack hAlign="center" gap={1}>
                    <Text weight="semibold">{verbs[op]}</Text>
                    <Detail>{op}</Detail>
                  </HStack>
                </TableHeaderCell>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.map((p) => (
              <TableRow key={p}>
                <TableHeaderCell scope="row">{rowTitle(p)}</TableHeaderCell>
                <TableCell>
                  <Detail>{scope(target, p)}</Detail>
                </TableCell>
                {ops.map((op) => (
                  <TableCell key={op}>
                    <HStack hAlign="center">{cell(p, op)}</HStack>
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <AlertDialog
        isOpen={next !== null}
        onOpenChange={(open) => {
          if (!open) request(null);
        }}
        title="편집 중인 권한을 버릴까요?"
        description="다른 역할로 이동하면 적용하지 않은 변경이 사라집니다."
        actionLabel="버리고 이동"
        cancelLabel="계속 편집"
        onAction={() => {
          if (next) setTarget(next);
        }}
      />
    </PageFrame>
  );
}
