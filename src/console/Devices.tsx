import { Text } from "@astryxdesign/core/Text";
import { VStack } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import type { Report, Receipt } from "../daemonManagement/model";
import { useData } from "./api";
import { PageFrame, Loading, Detail } from "./parts";

interface Device {
  device_id: string;
  organization_id: string;
  report: Report;
  receipt: Receipt;
  authorization: "authorized" | "denied" | "unknown";
  freshness: string;
}
interface Job {
  job_id: string;
  device_id: string;
  resource: { id: string };
  observed_at: string | null;
  state: keyof typeof results;
  freshness: string;
}
const results = {
  queued: "전달 대기",
  completed: "회수 완료 관측",
  termination_unknown: "신규 실행 차단 · 종료 미확인",
  expired_unconfirmed: "전달 기한 만료 · 집행 여부 미확인",
};
const date = (v: number | string) => new Date(v).toLocaleString("ko-KR");
function DeviceRow({ device }: { device: Device }) {
  const { status, sequence, observed_at } = device.report;
  const auth = { authorized: "IAM 허용", denied: "IAM 허용 안 됨", unknown: "IAM 확인 불가" }[device.authorization];
  const policy = { valid: "유효", expired: "만료", unverified: "미확인" }[status.policy?.state ?? "unverified"];
  const execution = { preflight_passed: "사전 검사 통과", blocked: "차단", unverified: "미확인" }[
    status.execution?.state ?? "unverified"
  ];
  return (
    <ListItem
      label={
        <VStack gap={1}>
          <Text weight="semibold" wordBreak="break-word">
            {device.device_id}
          </Text>
          <Detail>
            {auth} · {device.freshness === "fresh" ? "최근 보고" : "보고 지연"} · 로컬 연결{" "}
            {status.connection === "connected" ? "연결됨" : "확인 불가"}
            {" · 정책 " +
              policy +
              (status.policy?.revision ? " (v" + status.policy.revision + ")" : "") +
              " · 실행 " +
              execution}
          </Detail>
          <Detail>
            조직 {device.organization_id} · 순번 {sequence} · 관측 {date(observed_at)} · 수신{" "}
            {date(device.receipt.received_at)}
          </Detail>
          {status.recent_events?.map((item) => (
            <Detail key={item.sequence}>
              이벤트 #{item.sequence} · {item.kind} · {date(item.timestamp)}
            </Detail>
          ))}
        </VStack>
      }
    />
  );
}
export function Devices({ page }: { page: "devices" | "jobs" }) {
  const state = useData<{ devices?: Device[]; jobs?: Job[] }>("daemon-management/" + page, true);
  if (!state.data) return <Loading {...state} />;
  const { devices, jobs } = state.data;
  return (
    <PageFrame
      title={page === "devices" ? "기기 보고" : "기기 작업"}
      subtitle="마지막으로 수신한 보고입니다. 보고가 지연되면 현재 상태를 확인할 수 없습니다."
    >
      {!devices?.length && !jobs?.length && <EmptyState title="보고된 내역이 없습니다." />}
      <List hasDividers>
        {devices?.map((d) => (
          <DeviceRow key={d.device_id} device={d} />
        ))}
        {jobs?.map((j) => (
          <ListItem
            key={j.job_id}
            label={
              <VStack gap={1}>
                <Text weight="semibold" wordBreak="break-word">
                  {j.resource.id} · {j.device_id}
                </Text>
                <Detail>
                  {results[j.state] ?? "결과 미확인"} ·{" "}
                  {j.freshness === "fresh" ? "최근 보고" : "보고 지연 · 현재 상태 미확인"}
                </Detail>
                <Detail>
                  작업 {j.job_id} · {j.observed_at ? date(j.observed_at) : "결과 보고 없음"}
                </Detail>
              </VStack>
            }
          />
        ))}
      </List>
    </PageFrame>
  );
}
