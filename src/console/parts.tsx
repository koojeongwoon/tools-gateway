// The header, main region and row spacing follow the Astryx table template.
import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import {
  Layout,
  LayoutContent,
  LayoutHeader,
  LayoutFooter,
  VStack,
  HStack,
  StackItem,
} from "@astryxdesign/core/Layout";
import { Text, Heading } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Selector } from "@astryxdesign/core/Selector";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { ArrowRightIcon, ArrowLeftIcon, ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Spinner } from "@astryxdesign/core/Spinner";

export function Loading({ error, reload }: { error: string; reload: () => void }) {
  return (
    <VStack gap={3} padding={6} hAlign="center">
      {error ? (
        <>
          <Text color="secondary">{error}</Text>
          <Button label="다시 시도" onClick={reload} />
        </>
      ) : (
        <HStack gap={2} vAlign="center">
          <Spinner />
          <Text color="secondary">불러오는 중…</Text>
        </HStack>
      )}
    </VStack>
  );
}

export function PageFrame({
  title,
  subtitle,
  action,
  toolbar,
  footer,
  children,
  narrow = false,
}: {
  title: string;
  subtitle?: ReactNode;
  action?: ReactNode;
  toolbar?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  narrow?: boolean;
}) {
  const phone = useMediaQuery("(max-width: 25em)");
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "instant" });
  }, [title]);
  return (
    <HStack hAlign="center">
      <VStack width="100%" maxWidth={narrow ? 720 : 1120}>
        <Layout
          height="auto"
          header={
            <LayoutHeader hasDivider padding={4}>
              <VStack gap={4}>
                <HStack wrap="wrap" gap={3} vAlign="center">
                  <StackItem size="fill">
                    <Heading level={1} type={phone ? undefined : "display-3"} weight="bold">
                      {title}
                    </Heading>
                  </StackItem>
                  {action}
                </HStack>
                {subtitle && (
                  <Text color="secondary" textWrap="pretty">
                    {subtitle}
                  </Text>
                )}
                {toolbar}
              </VStack>
            </LayoutHeader>
          }
          content={
            <LayoutContent isScrollable={false} padding={0}>
              {children}
            </LayoutContent>
          }
          footer={
            footer ? (
              <LayoutFooter padding={4} hasDivider>
                {footer}
              </LayoutFooter>
            ) : undefined
          }
        />
      </VStack>
    </HStack>
  );
}

export function Detail({ children }: { children: ReactNode }) {
  return (
    <Text color="secondary" type="supporting" wordBreak="break-word">
      {children}
    </Text>
  );
}

export function McpAddress() {
  const address = location.origin + "/mcp";
  const [result, set] = useState<"copied" | "failed">();
  return (
    <VStack gap={1}>
      <Text weight="medium">MCP 서버 주소</Text>
      <HStack gap={2} vAlign="center">
        <StackItem size="fill">
          <TextInput label="MCP 서버 주소" isLabelHidden value={address} isReadOnly width="100%" />
        </StackItem>
        <Button
          label={result === "copied" ? "복사 완료" : "주소 복사"}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(address);
              set("copied");
            } catch {
              set("failed");
            }
          }}
        />
      </HStack>
      <Detail>
        {result === "failed"
          ? "주소를 선택해 직접 복사하세요."
          : "클라이언트에 이 주소를 추가하고 OAuth로 로그인하세요."}
      </Detail>
    </VStack>
  );
}
type Options = { value: string; label: string; isDisabled?: boolean }[];
export function Pick({
  label,
  value,
  options,
  change,
  width,
  hidden = false,
  small = false,
  render,
  disabled = false,
}: {
  label: string;
  value: string;
  options: Options;
  change: (value: string) => void;
  width?: ComponentProps<typeof Selector>["width"];
  hidden?: boolean;
  small?: boolean;
  disabled?: boolean;
  render?: (value: string) => ReactNode;
}) {
  const touch = useMediaQuery("(pointer: coarse)");
  return (
    <Selector
      label={label}
      isLabelHidden={hidden}
      options={options}
      value={value}
      width={width}
      size={touch ? "lg" : small ? "sm" : "md"}
      isDisabled={disabled}
      presentation="popover"
      variant={small ? "ghost" : "input"}
      renderValue={render ? (opt) => render(opt.value) : undefined}
      onChange={(v) => {
        if (v !== null && v !== value) change(v);
      }}
    />
  );
}
export function opt(values: Record<string, string>) {
  return Object.entries(values).map(([value, label]) => ({ value, label }));
}
export type Change = { key: string; title: string; before: string; after: string; sensitive?: boolean };
export function Pending({ changes, reset, review }: { changes: Change[]; reset: () => void; review: () => void }) {
  return (
    <HStack gap={2} wrap="wrap" vAlign="center" hAlign="between">
      <Text weight="medium" color="accent">
        변경 {changes.length}건
      </Text>
      <HStack gap={2}>
        <Button label="되돌리기" variant="ghost" onClick={reset} />
        <Button label="변경 검토" variant="primary" onClick={review} />
      </HStack>
    </HStack>
  );
}
export function Review({
  changes,
  scope,
  busy,
  apply,
  back,
}: {
  changes: Change[];
  scope: string;
  busy: boolean;
  apply: () => void;
  back: () => void;
}) {
  return (
    <PageFrame
      title="변경 검토"
      narrow
      subtitle={scope}
      action={
        <Button
          label="편집으로"
          variant="ghost"
          isDisabled={busy}
          icon={<Icon icon={ArrowLeftIcon} />}
          onClick={back}
        />
      }
      footer={
        <HStack wrap="wrap" gap={3} hAlign="between" vAlign="center">
          <Detail>저장 후 다음 요청부터 적용됩니다.</Detail>
          <Button variant="primary" isLoading={busy} label={changes.length + "건 적용"} onClick={apply} />
        </HStack>
      }
    >
      <List hasDividers>
        {changes.map((change) => (
          <ListItem
            key={change.key}
            label={<Text weight="semibold">{change.title}</Text>}
            description={
              <HStack wrap="wrap" gap={2} vAlign="center">
                <Detail>{change.before}</Detail>
                <Icon size="sm" icon={ArrowRightIcon} />
                <Text weight="medium">{change.after}</Text>
              </HStack>
            }
            endContent={
              change.sensitive ? <Icon icon={ExclamationTriangleIcon} label="주의" color="warning" /> : undefined
            }
          />
        ))}
      </List>
      {changes.some((c) => c.sensitive) && (
        <VStack padding={4}>
          <Text weight="medium">표시한 항목은 쓰기·실행 범위가 넓어지거나 기존 권한이 회수됩니다.</Text>
        </VStack>
      )}
    </PageFrame>
  );
}
