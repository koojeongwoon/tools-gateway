# 회사 도구 접근 정책과 호출 이력 v1

직원은 Gateway의 **회사 도구**에서 배정된 도구, 사용 조건, 최근 호출 결과를 확인한다. 조직 관리자는 같은 사건 ID로 조직 내 호출을 찾고 기기의 마지막 보고를 따로 볼 수 있다. 첫 대상은 조직이 지정된 사내 위키 검색이다. 이 변경에는 운영 사용자 배정과 배포가 포함되지 않는다.

## 설정과 적용 범위

기존 upstream 설정에 선택 항목인 `enterprisePolicy`를 추가한다. 아래는 합성 예시다. `userIds`는 Gateway의 `users.id`이며 이메일, IAM subject 또는 단말에서 받은 ID를 쓰지 않는다. 사용자는 한 조직에만 배정한다. 운영자 설정은 기동 시 읽으며 정책 버전은 운영자가 올린다.

```yaml
upstreams:
  - id: pilot-wiki
    toolPrefix: wiki
    networkScope: cluster
    endpoint: http://wiki.tools.svc/mcp
    transport: streamable-http
    auth:
      mode: gateway-delegation
      audience: wiki-service
      targetTenantId: tenant-example
      targetOrganizationId: org-example
toolPolicy:
  default: deny
  allow: ["wiki.*"]
  deny: []
enterprisePolicy:
  schemaVersion: 1
  revision: 1
  externalInspection: disabled
  organizations:
    - id: org-example
      userIds: [tg_usr_fixture]
      upstreams:
        - prefix: wiki
          tools:
            - {name: search, requires: user}
            - {name: export, requires: registered-device}
```

- 전용 prefix를 사용한다. 등록된 조직 upstream은 개인 계정과 다른 조직에서 보이지 않으며 해당 계정으로 위임 토큰도 요청하지 않는다. 이미 개인과 공유하는 upstream을 지정하면 기존 접근이 달라진다. 운영 적용 전에 사용자·접두사·전역 권한을 대조한다.
- SSO와 `TOOLS_GATEWAY_SERVICE_ACCESS_ENFORCEMENT_ENABLED=true`, DB, Redis, 감사 기록과 기존 IAM 위임 자격 증명이 필요하다. 관리자 조회에는 IAM의 `tools-gateway-device-reader` 자격 증명인 `DAEMON_DEVICE_READER_SECRET`이 필요하다. 관리 보고 수신 기능이 꺼져 있어도 관리자 권한을 확인할 수 있다. 인증값은 저장소에 넣지 않는다.
- 관리 계정은 개인 MCP 등록과 키 발급을 중단한다. 기존 키와 연결의 조회·삭제는 유지한다. 개인 계정에는 기존 경로를 유지한다. 배정 해제는 개인 접근을 재개할 수 있으므로 퇴사자는 IAM 권한 회수부터 처리해야 한다.
- 요청의 사용자 권한·전역 허용 및 거부·조직의 정확한 도구명·IAM 조직 위임이 모두 필요하다. `tools/list`와 `tools/call` 모두 검사하고 실제 호출 직전에 인증과 사용자 권한을 다시 읽는다. 같은 도구를 개인 MCP로 등록해도 조직용 권한이 생기지 않는다.
- `user`는 기기 조건 없는 승인 도구에만 쓴다. `registered-device`는 개별 MCP 요청과 기기를 연결할 검증 수단이 아직 없어 목록에서 숨기고 차단한다. 관리용 DPoP 토큰, 등록 보고, 임의 헤더와 URL 인자는 기기 증명으로 인정하지 않는다. 기기 조건을 낮추는 용도로 `user`를 지정하지 않는다.
- 이번 정책의 `externalInspection: disabled`는 관리 계정에서 Jev 자동 라우팅과 외부 검사를 사용하지 않는다는 명시적 결정이다. 로컬 인자·비밀값 검사와 응답 정제는 유지한다. 외부 검사가 반드시 필요한 도구는 이번 허용 범위에서 제외한다. 다기능 명령 도구와 Agent Tools 중계는 승인 대상으로 삼지 않는다. 세부 문서·행위 권한은 위임받은 서비스에서도 확인해야 한다.

## 조회와 검증

- `GET /enterprise`는 SSO 세션으로 연다. 같은 출처의 `POST /api/v1/enterprise/overview`는 빈 객체로 본인 이력을, `organization`으로 관리자 이력을 조회한다. 관리자는 매번 IAM에서 해당 조직의 ORG_ADMIN 및 사용자·서비스 버전을 확인한다. `event`에 UUID를 지정해 사건을 조회할 수 있다. 기본값은 최근 50건이다.
- 사건 ID는 서버가 만들며 관리 요청의 `X-Gateway-Event-Id`에 담는다. 사전 차단 시 응답에도 담는다. 마이그레이션 16은 감사 테이블에 별도의 정책 문맥을 추가한다. 사용자 인자에서 조직을 추출하지 않는다. 기존 비동기 저장 경로이므로 기록이 지연되거나 누락될 수 있다. SDK 입력 검증에서 중단한 모든 요청의 저장을 보장하지 않는다.
- 기기 목록은 마지막 보고가 있는 기기 최대 100대다. 90초가 지난 보고는 지연으로 표시한다. 보고가 없는 기기의 등록·회수 상태를 추정하지 않는다. 원격 호출을 특정 기기에 귀속하지 않는다. 로컬 정책 버전과 Gateway 정책 버전은 별개다. 도구 응답 성공은 실제 외부 데이터 전송 증거가 아니다.
- Agent Kit은 공개 OAuth 리소스 메타데이터의 `tools_gateway` v1만 읽는다. 여기에는 연결 ID, 요청별 인가 방식과 기기 증명 미지원 여부만 제공한다. 계정·조직·도구 정보는 공개하지 않는다.

## 회귀와 복구

운영 전 별도 환경에서 두 조직과 개인 계정으로 검색, 기기 필수 도구 차단, 권한 철회, 타 조직 조회 거부, IAM 실패, 잘못된 설정 거부를 확인한다. 개인용 Hermes·Orbit의 실제 호출은 별도로 검증한다. 정책 복구 시 이전 검증 내용을 더 높은 버전으로 재발행하고 모든 인스턴스가 같은 설정을 읽는지 확인한다. 설정 삭제나 구버전 바이너리 복귀는 조직 제한을 해제할 수 있다. 이때는 먼저 관리 upstream을 전체 차단하고 위임 권한을 회수한다. 기존 이력은 보존한다.
