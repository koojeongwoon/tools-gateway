// Copyright (c) Meta Platforms, Inc. and affiliates.
// Application shell adapted from the Astryx table template. PageFrame owns the content layout.
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { AppShell } from "@astryxdesign/core/AppShell";
import { TopNav } from "@astryxdesign/core/TopNav";
import { SideNav, SideNavItem, SideNavSection } from "@astryxdesign/core/SideNav";
import { VStack, HStack } from "@astryxdesign/core/Layout";
import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import {
  ShieldCheckIcon,
  AdjustmentsHorizontalIcon,
  ServerStackIcon,
  ComputerDesktopIcon,
  KeyIcon,
  CircleStackIcon,
  ClockIcon,
  UserGroupIcon,
  QueueListIcon,
  CommandLineIcon,
  RectangleStackIcon,
  Squares2X2Icon,
  ArrowRightOnRectangleIcon,
  HandRaisedIcon,
  ChatBubbleLeftRightIcon,
  ListBulletIcon,
} from "@heroicons/react/24/outline";
import { can, labels, menus, roleNames, type AccessContext, type Menu } from "../domain/gatewayPermissions";
import { consolePath, type ConsoleSelection } from "../domain/consoleRoutes";
import { useNavigation } from "./navigation";
import { api, explain, useData, type PageProps } from "./api";
import { Pick, Detail, Loading } from "./parts";
import { Tools } from "./Tools";
import { Roles } from "./Roles";
import { Clients } from "./Clients";
import { Resources, Activity } from "./Resources";
import { Devices } from "./Devices";
import { Catalog } from "./Catalog";
import { Elicitation } from "./Elicitation";
import { Tasks } from "./Tasks";
import { Enterprise } from "./Enterprise";

const icons: Record<Menu, ComponentProps<typeof Icon>["icon"]> = {
  tools: ShieldCheckIcon,
  roles: AdjustmentsHorizontalIcon,
  approvals: HandRaisedIcon,
  clients: ComputerDesktopIcon,
  servers: ServerStackIcon,
  keys: KeyIcon,
  permissions: ListBulletIcon,
  devices: CircleStackIcon,
  calls: ClockIcon,
  changes: QueueListIcon,
  enterprise: UserGroupIcon,
  catalog: RectangleStackIcon,
  elicitation: ChatBubbleLeftRightIcon,
  tasks: CommandLineIcon,
  jobs: QueueListIcon,
};
const groups: [string, Menu[]][] = [
  ["접근 제어", ["tools", "approvals", "roles"]],
  ["연결 관리", ["clients", "servers", "keys", "permissions"]],
  ["MCP 설정", ["catalog", "elicitation", "tasks"]],
  ["조직 및 기기", ["enterprise", "devices", "jobs"]],
  ["활동", ["calls", "changes"]],
];
type Destination = Menu | "logout" | "reload";

export default function Gateway() {
  const state = useData<AccessContext>("access");
  if (!state.data) return <Loading {...state} />;
  return <Console actor={state.data} refresh={state.reload} />;
}

function Console({ actor, refresh }: { actor: AccessContext; refresh(): void }) {
  const visible = menus.filter((m) => can(actor.grants, m));
  const [oauthResult] = useState(() => new URLSearchParams(location.search).get("mcp"));
  const [revision, update] = useState(0);
  const [notice, flash] = useState<{ error: boolean; text: string }>();
  const [dirty, change] = useState(false);
  const [pending, confirm] = useState<{ menu: Destination; selection?: ConsoleSelection }>();
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const { route, destination, open, traversal, decide } = useNavigation(visible[0], dirty || busy, () => {
    change(false);
    flash(undefined);
    update((n) => n + 1);
  });
  const page = route?.menu;
  const role = route?.role ?? "personal";
  const compact = useMediaQuery("(max-width: 56em)");
  const phone = useMediaQuery("(max-width: 34em)");
  useEffect(() => {
    const result = oauthResult;
    if (result && ["cancelled", "failed", "expired"].includes(result)) {
      flash({
        error: true,
        text:
          result === "cancelled"
            ? "웹 MCP 연결을 취소했습니다."
            : result === "expired"
              ? "연결 요청이 만료됐습니다. MCP를 다시 연결하세요."
              : "웹 MCP 연결에 실패했습니다. 로그인한 계정과 같은 계정으로 다시 연결하세요.",
      });
    }
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) location.reload();
    };
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, []);
  useEffect(() => {
    document.title = page ? labels[page] + " · Tools Gateway" : "Tools Gateway";
  }, [page]);
  useEffect(() => {
    if (traversal && busy) decide(false);
  }, [traversal, busy]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = window.setTimeout(() => flash(undefined), 4200);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const run: PageProps["run"] = async (operation, success) => {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    flash(undefined);
    try {
      const destination = await operation();
      if (destination && visible.includes(destination.menu)) open(destination);
      if (success) {
        change(false);
        if (!destination) {
          if (page === "roles" && role === actor.role) refresh();
          else update((n) => n + 1);
        }
        flash({ error: false, text: success });
      }
    } catch (error) {
      flash({ error: true, text: explain(error) });
      window.scrollTo({ top: 0, behavior: "instant" });
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  function move(menu: Destination, selection?: ConsoleSelection, discard = false) {
    if (busy) return;
    if (menu === page && !discard) {
      if (selection) open({ ...selection, menu }, true);
      return;
    }
    if (dirty && !discard) {
      confirm({ menu, selection });
      return;
    }
    confirm(undefined);
    change(false);
    if (menu === "reload") {
      refresh();
      return;
    }
    if (menu === "logout") {
      run(async () => {
        const result = await api<{ signoutUrl: string }>("auth/logout", "POST");
        location.assign(result.signoutUrl);
      });
      return;
    }
    if (!visible.includes(menu)) return;
    const last = destination(menu);
    // Opening a server narrows the inventory, not the client being edited.
    if (menu === "tools" && page === "servers") open({ menu, client: last.client, ...selection });
    else open(selection ? { ...selection, menu } : last);
  }
  const props: PageProps = {
    actor,
    busy,
    selection: route ?? {},
    dirty: change,
    go: move,
    refresh: () => move("reload"),
    run,
  };
  const content = () => {
    if (page && !visible.includes(page))
      return (
        <EmptyState
          title="이 메뉴를 조회할 권한이 없습니다."
          description="다른 메뉴를 선택하거나 관리자에게 조회 권한을 요청하세요."
          actions={visible[0] && <Button label={labels[visible[0]] + " 열기"} onClick={() => move(visible[0])} />}
        />
      );
    switch (page) {
      case "tools":
        return <Tools {...props} />;
      case "roles":
        return <Roles {...props} target={role} choose={(role) => move("roles", { role })} />;
      case "clients":
        return <Clients {...props} />;
      case "catalog":
        return <Catalog {...props} />;
      case "elicitation":
        return <Elicitation {...props} />;
      case "tasks":
        return <Tasks {...props} />;
      case "enterprise":
        return <Enterprise />;
      case "keys":
      case "servers":
      case "permissions":
        return <Resources {...props} page={page} />;
      case "calls":
      case "changes":
      case "approvals":
        return <Activity {...props} page={page} />;
      case "devices":
      case "jobs":
        return <Devices page={page} />;
      default:
        return visible.length ? (
          <VStack gap={2} padding={4}>
            {visible.map((m) => (
              <Button key={m} label={labels[m]} onClick={() => move(m)} />
            ))}
          </VStack>
        ) : (
          <EmptyState title="열 수 있는 메뉴가 없습니다." description="관리자에게 메뉴 조회 권한을 요청하세요." />
        );
    }
  };
  const nav = (
    <SideNav aria-label="주 메뉴">
      {groups.map(([title, items]) => {
        const links = items.filter((m) => visible.includes(m));
        return links.length ? (
          <SideNavSection key={title} title={title}>
            {links.map((m) => (
              <SideNavItem
                key={m}
                label={labels[m]}
                icon={icons[m]}
                isSelected={page === m}
                href={consolePath(destination(m))}
                onClick={(event) => {
                  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                    return;
                  event.preventDefault();
                  move(m);
                }}
              />
            ))}
          </SideNavSection>
        ) : null;
      })}
    </SideNav>
  );
  const brand = (
    <HStack gap={2} vAlign="center">
      {!phone && <Icon icon={Squares2X2Icon} color="blue" size="lg" />}
      <Text weight="bold" type={phone ? "body" : "large"} textWrap="nowrap">
        Tools Gateway
      </Text>
    </HStack>
  );
  const account = (
    <HStack gap={2} vAlign="center">
      {!phone && (
        <Text weight="medium" wordBreak="break-word">
          {actor.name}
        </Text>
      )}
      <Detail>{roleNames[actor.role]}</Detail>
      <Button
        variant="ghost"
        label="로그아웃"
        isIconOnly
        icon={<Icon icon={ArrowRightOnRectangleIcon} />}
        onClick={() => move("logout")}
      />
    </HStack>
  );
  return (
    <AppShell
      height="auto"
      variant="surface"
      mobileNav={false}
      sideNav={compact ? undefined : nav}
      topNav={
        phone ? (
          <HStack padding={3} vAlign="center" hAlign="between" wrap="wrap" gap={2}>
            {brand}
            {account}
          </HStack>
        ) : (
          <TopNav label="계정" heading={brand} endContent={account} />
        )
      }
    >
      {compact && (
        <HStack paddingInline={4} paddingBlock={2} gap={2} wrap="wrap" vAlign="center">
          {visible.length > 0 && (
            <Pick
              label="주 메뉴"
              hidden
              value={page && visible.includes(page) ? page : ""}
              width={168}
              options={visible.map((m) => ({ value: m, label: labels[m] }))}
              change={(m) => move(m as Menu)}
            />
          )}
          {visible.includes("roles") && page !== "roles" && (
            <Button label="메뉴별 권한" variant="ghost" onClick={() => move("roles")} />
          )}
          {page === "roles" && visible.includes("tools") && (
            <Button label="도구 실행 권한" variant="ghost" onClick={() => move("tools")} />
          )}
        </HStack>
      )}
      {notice && (
        <VStack paddingInline={4} paddingBlockStart={3}>
          <Banner
            status={notice.error ? "error" : "success"}
            title={notice.text}
            isDismissable
            dismissLabel="닫기"
            onDismiss={() => flash(undefined)}
          />
          {notice.error && <Button label="새로고침" onClick={props.refresh} />}
        </VStack>
      )}
      <VStack key={revision}>{content()}</VStack>
      <AlertDialog
        isOpen={!!pending || (!!traversal && !busy)}
        title="변경을 버리고 이동할까요?"
        description="적용하지 않은 변경이 사라집니다."
        actionLabel="버리고 이동"
        cancelLabel="계속 편집"
        onAction={() => {
          if (traversal) decide(true);
          else if (pending) move(pending.menu, pending.selection, true);
        }}
        onOpenChange={(open) => {
          if (!open) {
            confirm(undefined);
            decide(false);
          }
        }}
      />
    </AppShell>
  );
}
