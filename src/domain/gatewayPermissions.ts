// Shared vocabulary only. The server derives the role and constrains every grant.
export const roleNames = {
  personal: "개인 사용자",
  developer: "개발자",
  member: "조직 구성원",
  manager: "조직 관리자",
  admin: "시스템 관리자",
} as const;
export type Role = keyof typeof roleNames;
export const personalRole = (system: string): Role =>
  system === "ADMIN" ? "admin" : system === "DEVELOPER" ? "developer" : "personal";
export const roles = Object.keys(roleNames) as Role[];
export const verbs = { C: "생성", R: "조회", U: "수정", D: "삭제" } as const;
export type Verb = keyof typeof verbs;
export const ops = Object.keys(verbs) as Verb[];
export const labels = {
  tools: "도구 실행 권한",
  approvals: "실행 승인",
  roles: "메뉴별 권한",
  clients: "클라이언트",
  servers: "MCP 서버",
  keys: "API 키",
  permissions: "기본 권한",
  catalog: "MCP 공개 설정",
  elicitation: "사용자 입력 설정",
  tasks: "작업 관리",
  enterprise: "조직 정책과 이력",
  devices: "기기 보고",
  jobs: "기기 작업",
  calls: "내 호출 기록",
  changes: "권한 변경 이력",
} as const;
export type Menu = keyof typeof labels;
export type Grants = Partial<Record<Menu, string>>;
export const menus = Object.keys(labels) as Menu[];
export const modes = { allow: "허용", ask: "승인 필요", deny: "차단" } as const;
export type Mode = keyof typeof modes;

const common = {
  clients: "CRUD",
  tools: "RU",
  approvals: "RU",
  servers: "CRUD",
  keys: "CRD",
  permissions: "R",
  catalog: "RU",
  elicitation: "RU",
  tasks: "RU",
  enterprise: "R",
  devices: "R",
  jobs: "CR",
  calls: "R",
  changes: "R",
};
const member = {
  clients: "R",
  tools: "R",
  approvals: "RU",
  servers: "RD",
  keys: "RD",
  permissions: "R",
  enterprise: "R",
  devices: "R",
  jobs: "R",
  calls: "R",
};
export const maximum: Record<Role, Grants> = {
  personal: { ...common },
  developer: { ...common },
  admin: { ...common, roles: "RU" },
  member,
  manager: { ...member, clients: "CRUD", tools: "RU", changes: "R", jobs: "CR" },
};

export function normalize(role: Role, menu: Menu, flags: string): string {
  // Never let an administrator remove the sole recovery path.
  if (role === "admin" && menu === "roles") return "RU";
  const allowed = maximum[role][menu] ?? "";
  return flags.includes("R") ? ops.filter((v) => flags.includes(v) && allowed.includes(v)).join("") : "";
}

export function can(grants: Grants, menu: Menu, action: Verb = "R"): boolean {
  const flags = grants[menu];
  return !!flags?.includes("R") && flags.includes(action);
}

export interface AccessContext {
  name: string;
  role: Role;
  organization?: string;
  grants: Grants;
}
export interface ToolChoice {
  name: string;
  title: string;
  available: boolean;
}
export interface ToolGroup {
  id: string;
  prefix: string;
  kind: "personal" | "shared" | "delegated" | "enterprise" | "gateway";
  state: "ready" | "disconnected" | "unavailable";
  tools: ToolChoice[];
}
export interface Client {
  id: string;
  name: string;
  clientId: string;
}
export interface GrantChange {
  id: string;
  tool: string;
  mode: Mode;
}
export interface ClientSetup {
  revision: string;
  clients: Client[];
  rules: (GrantChange & { stale?: boolean })[];
}
export const canPrepareClients = (grants: Grants) => can(grants, "clients", "C") && can(grants, "tools", "U");
export interface Workspace {
  revision: string | null;
  clients: Client[];
  seen: { clientId: string; lastSeen: string }[];
  setup?: ClientSetup;
}
export interface ToolView {
  revision: string | null;
  clients: Client[];
  rules: (GrantChange & { stale?: boolean })[];
  groups: ToolGroup[];
  connection: "disabled" | "disconnected" | "connected";
  setup?: ClientSetup & { catalogRevision: string };
}
export interface RolePolicy {
  role: Role;
  grants: Grants;
  revision: string | null;
}
