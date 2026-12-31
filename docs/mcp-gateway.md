# MCP Gateway 사용과 운영

Gateway는 `POST /mcp` 요청별로 신원과 권한을 확인한다. 최신 프로토콜은 `server/discover`로, 레거시는 `initialize`로 기능을 확인한다. 두 방식 모두 도구, 허용한 리소스와 프롬프트를 사용할 수 있다. GET과 DELETE는 405를 반환한다.

## 프롬프트와 리소스

운영자가 관리하는 upstream에서 실제 제공하는 항목만 `catalog`에 추가한다. 기본값은 빈 목록이다. 아래 예시는 `toolPrefix`가 `kb`인 upstream 항목의 일부다.

```yaml
toolPrefix: kb
catalog:
  prompts: [summary]
  resources:
    - name: guide
      uri: "kb://internal/doc"
```

| 클라이언트가 보는 이름 | 권한에 사용할 패턴 | 요청 |
| --- | --- | --- |
| `kb.summary` 또는 `?delimiter=_`에서 `kb_summary` | `kb.prompt.summary` | `prompts/list`, `prompts/get` |
| `gateway://kb/guide` | `kb.resource.guide` | `resources/list`, `resources/read` |

전역 `toolPolicy`와 사용자의 도구 권한, 토큰의 `tool:` 스코프가 모두 허용해야 한다. 거부 규칙을 먼저 적용한다. **기존 `kb.*`도 새 권한에 일치한다.** 항목을 켜기 전에 기존 와일드카드와 거부 규칙을 검토한다. 원본 URI를 직접 지정할 수 없고, 실제 읽기와 프롬프트 실행 직전에 권한을 다시 확인한다. 감사 로그에는 권한 이름과 인자 개수 등만 남긴다.

사용자 임의 URL, 조직 전용 위임, `agent-tools-cli-v1`에는 카탈로그를 열지 않는다. 리소스는 고정 URI만 지원하며 템플릿 목록은 비어 있다. 프롬프트의 본문은 텍스트, 이미지, 오디오로 제한한다. 별도 권한이 필요한 리소스 링크와 내장 리소스는 거부한다. 리소스와 프롬프트의 본문은 응답별로 텍스트와 Base64 문자열을 합쳐 최대 2 MiB까지 허용한다.

## 호출과 변경 알림

- 진행률을 요청한 호출에만 원래 클라이언트의 `progressToken`으로 알린다. 중간 알림은 100 ms 간격으로 제한하고 한 호출에 최대 256건을 전송한다. 상태 메시지를 마스킹하고 업스트림 토큰을 노출하지 않는다.
- 연결이 끊어지면 진행 중인 요청에 취소 신호를 보낸다. 레거시 `notifications/cancelled`는 같은 프로세스에서 같은 인증 토큰과 요청 ID의 호출이 하나만 있을 때 처리한다. 추적하는 레거시 호출은 중복 ID를 포함해 프로세스당 동시에 256개까지 허용한다. 이미 실행한 외부 작업은 취소해도 되돌아가지 않을 수 있다. 결과가 불명확하면 실행 상태부터 확인한다.
- 도구의 제목, 설명, 주석과 함께 크기를 제한한 인라인 이미지와 `openai/toolInvocation/invoking`, `openai/toolInvocation/invoked`만 표시 정보로 전달한다. 외부 아이콘 URL과 임의의 UI 연결 정보는 제외한다.
- 신버전 클라이언트는 `subscriptions/listen`에서 `toolsListChanged`, `promptsListChanged`, `resourcesListChanged`를 선택한다. 구독 중에만 15초 간격으로 재인증하고 보이는 목록의 해시를 비교한다. 변경 알림을 받으면 해당 목록을 다시 읽는다. 짧은 시간 내 변경됐다가 원복된 내용은 관측하지 못할 수 있다.
- 구독은 프로세스당 8개, 사용자당 2개, 한 번에 5분까지 허용한다. 종료 후에는 다시 구독하고 목록을 갱신한다. 레거시 클라이언트는 목록을 직접 갱신한다. 개별 리소스 본문 구독, sampling, elicitation, tasks는 중개하지 않는다.

## 메모리와 연결 수명

| 대상 | 보관 범위와 한도 |
| --- | --- |
| 프로토콜 탐색 결과 | 최대 60초. 레거시 연결마다 초기화는 다시 수행 |
| 요청별 upstream 도구 목록 | 최대 15초. 더 짧은 upstream TTL과 0을 적용 |
| 공유 캐시 | 두 종류를 합쳐 프로세스당 128항목, UTF-8 데이터 2 MiB, 항목별 256 KiB. LRU 퇴출과 접근 시 만료 |
| 정적 upstream | 연결을 공유하고 목록 조회 또는 구독 시 15초 이상 지난 스냅샷을 한 번만 갱신 |
| 본문 | 요청별 24 MiB. 1 MiB 초과 업로드에는 합계 24 MiB 제한도 적용. 구독 요청은 32 KiB |

캐시는 사용자, 인증 토큰, 키, 역할, 권한, 정책 버전과 upstream 설정을 해시해 분리한다. IAM 위임 토큰 교환은 매번 수행한다. 공유 캐시에 SDK 클라이언트, AJV 검증기, 원본 인증 정보, 실행 결과와 리소스 본문은 넣지 않는다.

업로드 용량이 부족하면 도구 실행 전에 HTTP 429와 `Retry-After`를 반환한다. 요청 한도 초과는 413이다. 큰 JSON과 길이를 모르는 JSON은 파싱 전에 비 ASCII 문자를 이스케이프한다. 변환된 크기에도 Fastify 본문 한도가 적용된다. Docker 이미지의 기본 `NODE_OPTIONS`는 `--max-old-space-size-percentage=55`다. 이 설정은 V8의 old space에 적용되며 컨테이너 전체 메모리는 별도로 관측한다.

## 코드 경계와 검증

`domain`은 경로, 목록의 공개 범위와 호출 인터페이스를 정의한다. `application`은 권한별 탐색, 위임, 변경 비교와 구독 수명을 관리한다. `api`와 `server`가 HTTP와 MCP 입력을 받고 `upstream`이 SDK 연결과 캐시를 구현한다. 의존성은 `main.ts`에서 조립한다.

```sh
bash scripts/test-build.sh
node --max-old-space-size=128 --expose-gc scripts/mcp-memory.mjs 10000
```

반복 시험은 로컬 SDK 양쪽과 Gateway를 한 프로세스에서 실행한다. 사용자별 목록 격리, 진행률과 호출 건수, 종료한 구독과 수거된 요청 연결 수, 캐시 한도를 검증한다. 강제 GC는 이 진단에서만 사용한다. 운영과 비슷한 부하를 확인할 때는 컨테이너에서 강제 GC 없이 `memory.current`, `memory.peak`, `memory.events`와 요청 성공 건수를 함께 확인한다.
