# Tools Gateway

여러 upstream MCP 서버를 하나의 MCP endpoint로 통합하는 정책 기반 Tool Gateway입니다.

## Architecture boundary

```text
Oracle k3s

Agent Pods
    |
    v
Tools Gateway (ClusterIP behind authenticated Ingress)
    |
    +-- Knowledge MCP (cluster Service DNS)
    +-- Context7 MCP (external HTTPS)

Vault -> ESO -> Gateway environment -> upstream Authorization header
                   |
                   +-> PostgreSQL (service-owned DB and role)
```

- Skill과 작업 판단은 각 MCP client가 소유합니다.
- Gateway는 MCP server이면서 upstream에 대해서는 MCP client입니다.
- 운영 카탈로그 upstream과 비민감 연결 정보는 Git에서 관리하는 YAML 파일로 선언합니다.
- 운영 카탈로그는 MCP가 Gateway/IAM 신원을 검증하는 `gateway-delegation`과 MCP 자체 credential을 쓰는 `provider-credential` 중 하나를 반드시 선언합니다.
- 사용자 임의 URL 등록은 소유자별 `provider-credential`만 지원하며 IAM 사용자 신원을 외부 URL에 위임하지 않습니다.
- Gateway는 Vault에 직접 접근하지 않습니다.
- Gateway Service는 `ClusterIP`를 유지하고 `/mcp`만 인증이 강제된 Traefik Ingress로 공개합니다.
- 도구 조회와 실행, 취소, 진행률을 중개합니다. 대시보드의 **MCP 공개 설정**에서 서버별 리소스와 프롬프트를 자동 탐색하고 공개할 항목을 선택할 수 있습니다. [설정과 권한, 구독 및 메모리 한도](docs/mcp-gateway.md)를 참고하세요.

### 관리 콘솔과 도구 실행 권한

SSO 로그인 후 [클라이언트](https://tools-gateway.lynply.com/clients)에서 MCP 연결 주소를 복사합니다.
[도구 실행 권한](https://tools-gateway.lynply.com/tools)에서는 **클라이언트 → MCP 서버 → 도구** 순으로 권한을 관리합니다.
시스템 관리자는 **메뉴별 권한**에서 역할별 생성·조회·수정·삭제를 설정합니다.
화면에 메뉴가 표시되는 조건과 관리 API가 허용되는 조건은 같은 권한표를 사용합니다.

**최초 설정을 활성화하기 전까지 기존 권한이 유지됩니다.** 클라이언트에서 여러 앱을 초안에 추가하고 서버별 도구 권한을 미리 저장할 수 있습니다.
**활성화 검토**에서 전체 목록을 확인한 뒤 한 번에 적용합니다. 그때부터 미등록 앱과 선택하지 않은 도구는 차단됩니다.
[최초 설정 순서와 403 확인 방법](docs/gateway-access.md)을 참고하세요.

### MCP 클라이언트 호환성

`POST /mcp`에서 두 가지 연결 방식을 함께 지원합니다. SDK가 요청 본문과 HTTP 헤더를 검증하고 요청마다 독립된 서버를 구성합니다.

| 프로토콜 | 연결 시 요청 | 도구 실행 |
| --- | --- | --- |
| `2026-07-28` | 필요하면 `server/discover`로 지원 버전과 기능 확인 | 각 요청에 버전과 클라이언트 정보를 포함해 `tools/list`, `tools/call` 실행 |
| `2025-11-25` 및 SDK가 지원하는 이전 버전 | `initialize` 후 `notifications/initialized` 전송 | 협상한 버전으로 기존 Streamable HTTP 사용 |

두 방식 모두 모든 POST에서 Bearer 토큰을 검증합니다. 탐색과 초기화에는 사용자별 업스트림 연결이나 위임 토큰 교환이 필요하지 않습니다. 도구 목록과 실행 권한은 요청별로 확인합니다. 신버전은 `subscriptions/listen`으로 목록 변경 알림을 받을 수 있습니다. 신버전 요청은 `Mcp-Method`와 도구 호출의 `Mcp-Name`을 본문에 맞춰 보내야 합니다. 버전 헤더만 바꾸면 SDK가 불일치 오류를 반환할 수 있습니다.

## Database

SaaS 데이터 계층을 활성화하면 Gateway는 기동 시 PostgreSQL 연결을 확인하고
advisory lock 아래에서 미적용 마이그레이션을 트랜잭션으로 실행합니다. 연결 또는
마이그레이션이 실패하면 요청을 받지 않고 기동에 실패합니다.

운영 자격증명은 Vault `infra/tools-gateway-db`의 `username`, `password`에 저장하고
External Secrets Operator가 `PGUSER`, `PGPASSWORD`로 주입합니다. 관리자 PostgreSQL
계정은 Gateway에 제공하지 않습니다.

- `DATABASE_ENABLED`: 운영에서는 `true`; 로컬 기본값은 `false`
- `PGHOST`, `PGPORT`, `PGDATABASE`: 비민감 연결 대상
- `PGUSER`, `PGPASSWORD`: Secret으로만 주입
- `PGPOOL_MAX`: 연결 풀 상한, 기본값 `10`
- `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`: 인증 캐시 및 `auth:events` Stream
- `MCP_RESOURCE_URL`: IAM 토큰의 대상이 되는 공개 MCP URL (기본값 `https://tools-gateway.lynply.com/mcp`)
- `MCP_OAUTH_SCOPE`: `/mcp` 접속에 필요한 OAuth 스코프 (기본값 `mcp`)

첫 마이그레이션은 `users`, `user_service_permissions`, `api_keys`,
`user_mcp_upstreams`, `tool_usage_logs`와 `schema_migrations`를 생성하고
`admin@snappytory.com` 초기 관리자 행을 멱등 시딩합니다.

Redis Stream 사용자 이벤트는 `auth:events`의 `data` 필드에 아래 JSON 계약을
담습니다. 알 수 없거나 손상된 이벤트는 적용하지 않고 `auth:events:dlq`로 보냅니다.

```json
{
  "schema": "auth.user.v1",
  "eventId": "evt_...",
  "eventType": "USER_CREATED",
  "occurredAt": "2026-08-29T00:00:00Z",
  "subject": {
    "id": "auth-user-id",
    "email": "user@example.com",
    "name": "Example User"
  }
}
```

`USER_DISABLED`와 `USER_DELETED`는 사용자와 API Key를 비활성화하고 Redis 인증
캐시를 제거합니다. `POST /mcp`는 IAM OAuth Bearer 토큰을 요구합니다. 콘솔에서 발급한
API 키로 이 경로에 로그인할 수 없습니다. 도구 조회와 실행에는 전역 정책, 계정의 도구 패턴,
조직 제한과 등록한 OAuth 클라이언트의 개별 도구 권한을 모두 적용합니다.

Tool 권한은 MCP annotation의 `readOnlyHint`나 도구 이름의 동사를 해석하지 않습니다.
Gateway 권한은 “누가 어떤 Tool을 호출할 수 있는가”만 제어합니다. Tool 인자에 담긴
repository, document, tenant 등 실제 리소스 권한은 upstream MCP 서버가 최종적으로
검사해야 합니다.

## Tool names

upstream tool은 `<toolPrefix>.<tool-name>` 형식으로 외부에 노출됩니다.

```text
github.get_file
kubernetes.get_pods
```

`toolPrefix`는 Kubernetes namespace가 아닙니다. upstream 간 이름 충돌을 막고 호출 대상을 결정하는 routing key입니다.

## Upstream configuration

예시는 [config/upstreams.example.yaml](config/upstreams.example.yaml)에 있습니다.

```yaml
upstreams:
  - id: knowledge
    toolPrefix: knowledge
    networkScope: cluster
    endpoint: http://mcp-server.llm-wiki.svc.cluster.local/mcp
    transport: streamable-http
    enabled: true
    timeoutMs: 30000
    auth:
      mode: gateway-delegation
      audience: knowledge-service
      targetTenantId: ten_example
      targetOrganizationId: org_knowledge

  - id: context7
    toolPrefix: context7
    networkScope: external
    endpoint: https://mcp.context7.com/mcp
    transport: streamable-http
    enabled: true
    timeoutMs: 30000
    auth:
      mode: provider-credential
    headers:
      Authorization:
        env: CONTEXT7_AUTHORIZATION

toolPolicy:
  default: deny
  allow:
    - knowledge.*
    - context7.*
  deny: []
```

`deny`가 `allow`보다 우선합니다. 허용되지 않은 Tool은 `tools/list`에서 보이지 않으며, `tools/call` 실행 직전에도 같은 정책을 다시 검사합니다.

`auth.mode`는 생략할 수 없습니다.

- `gateway-delegation`: Gateway가 요청 사용자의 OAuth 토큰을 IAM에서 짧은 수명의 대상 MCP 토큰으로 교환합니다. `audience`는 MCP의 IAM client ID이며 대상 MCP는 IAM 서명, tenant, audience, scope와 사용자 subject를 검증해야 합니다. 정적 credential header와 함께 사용할 수 없습니다.
- `provider-credential`: 대상 MCP가 발급한 API key 또는 OAuth credential로 호출합니다. 운영 공용 credential은 `headers.<name>.env`로 주입하고, 사용자 임의 URL credential은 등록 사용자에게만 연결합니다.

`POST /api/v1/upstreams`로 등록하는 사용자 임의 URL은 요청에 `authMode: provider-credential`을 명시해야 합니다. `gateway-delegation` 등록은 운영 검토를 거쳐 GitOps 카탈로그에 추가합니다.

`networkScope`는 endpoint의 네트워크 경계를 명시하고 기동 전에 검증합니다.

- `cluster`: `.svc` 또는 `.svc.cluster.local`로 끝나는 Kubernetes Service hostname만 허용합니다.
- `external`: HTTPS만 허용하며 localhost, loopback, link-local, 사설 IPv4/IPv6 및 Kubernetes Service hostname을 거부합니다.

이 검증은 설정 실수와 명시적인 내부 주소 대상 SSRF를 줄이는 애플리케이션 경계입니다. DNS가 나중에 사설 IP로 해석되는 경우까지 막는 실제 네트워크 경계는 Kubernetes NetworkPolicy가 담당합니다.

`headers.<name>.env`에는 Secret 값이 아니라 환경변수 이름만 기록합니다. Gateway는 시작할 때 해당 환경변수를 읽어 upstream HTTP 요청에 헤더를 추가합니다. 참조한 환경변수가 없거나 빈 값이면 credential 없이 연결을 시도하지 않고 기동에 실패합니다.

```text
CONTEXT7_AUTHORIZATION=Bearer <Context7 API key>
```

실제 값은 Git이나 YAML에 넣지 않고 기존 Vault → ESO를 통해 Gateway Pod 환경변수로 주입합니다. Gateway는 헤더 값을 로그에 출력하지 않습니다.

## Kubernetes network boundary

운영 Service와 NetworkPolicy는 `__dev/k3s/namespaces/tool-gateway`에서 관리합니다. 배포 매니페스트는 다음 라벨을 계약으로 사용합니다.

- Gateway를 호출할 namespace: `tools-gateway-access: "true"`
- Gateway를 호출할 Agent Pod: `tools-gateway-client: "true"`
- upstream MCP namespace: `mcp-upstream-access: "true"`
- upstream MCP Pod: `mcp-upstream: "true"`

실제 namespace와 Pod에 라벨을 적용하고 Gateway Service는 `ClusterIP`로 유지합니다.
Traefik Pod만 Service 3000에 접근할 수 있으며 외부에는
`https://tools-gateway.lynply.com/mcp`만 노출합니다. `/healthz`와 `/readyz`는
Ingress로 공개하지 않습니다.

외부 upstream을 위해 TCP 443 egress를 허용하되 RFC1918, loopback 및 link-local CIDR은 해당 규칙에서 제외합니다. 내부 upstream은 별도의 namespace/Pod 라벨 규칙으로만 허용합니다.

## Development

Node.js 24 이상과 pnpm 11이 필요합니다.

```bash
pnpm install
cp config/upstreams.example.yaml config/upstreams.yaml
pnpm build
pnpm test
pnpm start
```

기본 endpoint:

- 리소스와 프롬프트 공개 설정은 SSO 로그인 후 `/catalog`에서 관리합니다.
- [MCP 작업 관리](docs/mcp-gateway.md#비동기-작업-mcp-tasks)(`/tasks`)에서 내 작업의 상태 확인과 취소, 서버별 Tasks 지원 여부 탐색과 허용 설정을 할 수 있습니다.
- 서버가 사용자에게 요청할 수 있는 확인 폼과 외부 링크는 [사용자 입력 설정](docs/mcp-gateway.md#사용자-입력-요청-elicitation)(`/elicitation`)에서 관리합니다. Knowledge의 지식 저장과 학습 후보 검토에는 폼을 지원하는 클라이언트가 필요합니다.
- MCP: `POST /mcp`
- Public MCP: `POST https://tools-gateway.lynply.com/mcp` (OAuth Bearer 액세스 토큰 필수)
- Liveness: `GET /healthz`
- PostgreSQL idle 연결과 각 Redis 소비자 연결의 `error` 이벤트를 처리한다.
  일시적인 의존성 중단은 연결 라이브러리가 복구하며, 프로세스를 종료하거나 업무 요청을
  자동 재실행하지 않는다. 경고에는 연결 URL·비밀번호·원본 오류를 기록하지 않는다.
- Readiness: `GET /readyz`

환경변수:

- `UPSTREAM_CONFIG`: upstream YAML 경로, 기본값 `config/upstreams.yaml`
- `HOST`: listen address, 기본값 `0.0.0.0`
- `PORT`: listen port, 기본값 `3000`

## Current completion gate

- 공식 MCP TypeScript SDK v2 사용
- 파일 기반 upstream 검증
- upstream tool discovery와 `toolPrefix` 적용
- `networkScope` 기반 cluster/external endpoint 검증
- 환경변수 참조 기반 upstream HTTP header 주입
- header Secret 누락 시 fail closed
- `tools/call` routing
- 알 수 없는 Tool fail closed
- deny-by-default 전역 Tool allow/deny 정책
- ClusterIP 및 ingress/egress NetworkPolicy 설계 계약
- MCP in-memory end-to-end test
- API Key 인증 및 Tool 단위 권한 필터
- Cloudflare Origin TLS + Traefik `/mcp` 전용 Ingress
- 외부 무키 401, health 404, 임시 키 `tools/list` E2E

운영용 `upstreams.yaml`, ConfigMap, ExternalSecret, Deployment, Service, NetworkPolicy 및 Argo CD Application은 GitOps 저장소인 `__dev/k3s`에서 관리합니다. 이 저장소에는 설정 스키마와 로컬 개발용 예제만 둡니다.

다음 단계는 k3s 매니페스트에서 Vault에 등록된 두 값을 ESO로 Gateway Pod 환경변수에 연결한 뒤 Knowledge와 Context7에 대한 `tools/list`와 안전한 읽기 `tools/call` 실통신을 검증하는 것입니다.

## Daemon management

Optional IAM-bound device reporting and owner dashboard: [configuration and local validation](docs/daemon-management-v1.md).

## agent-tools CLI upstream

독립 서비스의 범용 CLI 8개를 추가하는 예제는 [k3s의 Gateway upstream 예제](../k3s/operations/agent-tools/examples/gateway-upstream.yaml)에 있다. 기존 카탈로그를 대체하지 않고 upstream을 병합한다. 예제는 아직 비활성 상태이며 IAM 대상 client 등록·owner 바인딩·서비스 준비·사용자 권한 확인 뒤 활성화한다.

`payloadContract: agent-tools-cli-v1`은 cluster + gateway-delegation + agent-tools audience 조합에만 허용한다. 실제 라우트의 upstream ID를 확인하고 고정 도구·필드·크기·파일 이름·base64·출력 종류를 검증한다. 해당 경로는 파일 bytes·문서 ID·사용자가 요청한 메일/문서 본문·일회용 OAuth 연결 데이터를 변형하지 않는다. 일반 인자·UTF-8 문서의 secret egress 검사는 유지한다. 요청 파일·본문·callback은 감사 로그에 기록하지 않고 개수만 기록한다. 다른 도구는 기존 sanitizer를 그대로 사용한다. 전용 계약 도구는 일반 JEV smart dispatcher 대상에서 제외한다.

추가 교차 저장소 검증: `AGENT_TOOLS_TEST_PYTHON=/absolute/path/to/agent-tools/.venv/bin/python pnpm exec vitest run test/agentToolsHttp.test.ts`. 실제 Python MCP 서버와 별도 CLI 프로세스까지 통과하는 로컬 HTTP 검사이며 운영 호출이나 provider 쓰기를 수행하지 않는다.


같은 전용 upstream의 `agent_tools.api`는 고정된 범용 Python/native 작업과 임시 조각 전송만 받는다. 임의 Python 실행·서버 파일 경로·credential header·모델/Telegram/Git 프로필은 허용하지 않는다. 본문과 응답은 base64 bytes로 유지하여 큰 정수 ID와 파일을 변형하지 않는다. 1 MiB 조각 전송으로 기존 HTTP 24 MiB 상한을 유지하며, 서버가 전체 크기·SHA-256·만료·한 번만 소비되는 업로드 참조를 검증한다. API 감사에는 허용된 작업 이름만 남기고 본문/URL/callback/참조는 남기지 않는다. 일반 upstream 정책은 그대로다. 교차 저장소 HTTP 검사는 9 MiB 왕복과 업로드 참조 재사용 거절도 확인한다.

MCP resource tokens use the canonical IAM service enrollment `tools-gateway-service`
(`TOOLS_GATEWAY_MCP_SERVICE_ACCESS_CLIENT_ID`), independently of the confidential
`TOOLS_GATEWAY_CLIENT_ID` used for outbound delegation and existing web access.
When enforcement is enabled, the token must match an ACTIVE mirrored enrollment
version. The event consumer follows both client IDs; existing deployments must
bootstrap canonical enrollment state from IAM before accepting MCP traffic.
