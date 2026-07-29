# Ari 아키텍처

## 1. 목표와 현재 경계

Ari의 목표는 프로젝트 단위로 대화와 업무를 이어가고, Main Agent가 필요한 하위 Agent와 도구를 선택해 검증 가능한 결과를 만드는 개인용 업무 환경입니다.

현재 MVP의 배포 단위는 다음과 같이 명확히 제한합니다.

- 한 명의 사용자가 한 대의 PC에서 실행합니다.
- UI, API, 현재 Main Agent와 Provider Gateway는 **Next.js Web Gateway** 안에 있습니다.
- 기존 대화·설정 metadata는 `ARI_DATA_DIR` 아래의 **로컬 JSON 저장소**에 기록합니다.
- 선택적 Ari Agent Host는 별도 process에서 SQLite WAL의 scheduler lease, durable queue, state/outbox와 migration shadow를 소유합니다.
- 관리 작업 파일은 `ARI_WORKSPACE_ROOT` 또는 사용자 profile의 `.ari/workspaces` 아래에 두고, 연결 폴더는 서버가 canonical/real path를 검증한 read-only `WorkspaceBinding`으로만 읽습니다.
- 별도 PostgreSQL, Redis와 외부 메시지 브로커는 없습니다. AC-02A Agent Host는 로컬 loopback service입니다.
- host와 분리된 컨테이너·VM 샌드박스는 없습니다.

이 구조는 로컬 제품 경험과 Agent 정책을 빠르게 검증하기 위한 것입니다. 다중 사용자 또는 다중 인스턴스 운영 구조로 해석하면 안 됩니다.

## 2. 전체 구성

```mermaid
flowchart LR
    U["사용자 브라우저"] -->|"HTTP JSON / polling"| UI

    subgraph APP["단일 Next.js 프로세스"]
        UI["App Router UI"]
        API["Route Handlers"]
        ORCH["Main Agent Orchestrator"]
        DISP["In-process Dispatcher"]
        POLICY["Policy · Approval · Budget"]
        GW["Provider Gateway"]
        UI --> API --> ORCH
        ORCH --> POLICY
        ORCH --> DISP
        DISP --> GW
    end

    ORCH --> JSON["로컬 JSON 상태"]
    DISP --> WS["로컬 Workspaces / Artifacts"]
    GW --> LOCAL["사내 Local LLM"]
    GW --> OAI["선택적 OpenAI API"]
    GW --> GEM["선택적 Gemini API"]
    DISP --> CODEX["선택적 Codex Worker"]
```

브라우저는 Ari의 서버 API만 호출합니다. 공급자 키와 공급자 endpoint 인증은 서버 경계 밖으로 나가지 않습니다.

## 3. Main Agent는 모델이 아니라 오케스트레이터다

Main Agent를 하나의 고정 LLM과 동일시하지 않습니다. Main Agent는 애플리케이션 코드로 구현되는 제어 계층이며 다음 책임을 가집니다.

- 프로젝트, 대화와 Work Run의 상태 전이
- 데이터 분류와 공급자 허용 정책
- 작업 계획과 하위 작업 그래프 관리
- 하위 Agent 동시성 제한
- 호출별 사용량·예상 비용 기록과 공급자별 집계; 향후 누적 예산 예약과 한도 차단
- 사용자 승인 요청과 승인 결과 검증
- 재시도, fallback, 중단과 취소
- 이벤트, 근거, 결과물과 오류 기록
- 완료 조건과 검증 결과 확인

LLM은 계획 제안, 도구 인자 생성, 요약, 검증 같은 역할을 수행하지만 보안 정책, 예산 한도, 파일 경계 또는 승인 필요 여부를 변경할 권한이 없습니다.

### 권장 Agent 역할

| 역할 | 책임 | 일반적인 모델 선택 |
| --- | --- | --- |
| Planner | 목표를 단계와 완료 조건으로 분해 | 균형형 또는 상위 추론 모델 |
| Worker | 한 개의 경계가 분명한 하위 작업 수행 | 로컬·저비용 모델 우선, capability에 따라 선택 |
| Specialist | 코드, 문서, 검색 등 특정 도구 중심 작업 | 해당 도구에 최적화된 Worker |
| Verifier | 결과가 요구사항과 증거를 만족하는지 검사 | Worker와 다른 강한 모델 또는 결정론적 검사 |
| Synthesizer | 여러 결과를 사용자 응답으로 통합 | 대화 품질이 안정적인 모델 |

모든 요청에 모든 역할을 생성하지 않습니다. 짧은 Chat은 한 번의 모델 호출로 끝날 수 있고, 복잡한 Work만 Planner와 여러 Worker를 사용합니다.

## 4. Chat과 Work의 의미

### Chat

Chat은 대화 응답을 우선하는 저지연 경로입니다.

- 사용자 메시지를 저장하고 현재 대화 문맥을 구성합니다.
- 정책과 capability를 만족하는 모델 하나를 선택합니다.
- 현재 MVP는 완료된 응답을 반환하고 사용량을 기록합니다. 토큰 단위 SSE 스트리밍은 다음 단계의 전송 계층 확장입니다.
- 필요한 경우 읽기 전용 또는 낮은 위험의 도구를 호출할 수 있습니다.
- 별도의 복잡한 Run 그래프가 필요하지 않으면 생성하지 않습니다.

Chat에서도 비밀과 데이터 분류 정책은 동일하게 적용됩니다. 빠른 경로라는 이유로 local-only 규칙을 우회하지 않습니다.

### Work

Work는 목표와 완료 조건을 가진 지속 실행 경로입니다.

1. 사용자의 요청을 Run으로 생성합니다.
2. 데이터 등급, 필요한 capability, 예산과 승인 조건을 결정합니다.
3. Planner가 단계와 예상 결과물을 제안합니다.
4. Main Agent가 계획을 검증하고 하위 작업을 dispatcher에 넣습니다.
5. Worker가 작업을 수행하고 이벤트, 사용량과 artifact를 남깁니다.
6. 외부 전송, 파괴적 명령 또는 비가역 작업 전에는 승인을 기다립니다.
7. Verifier가 완료 조건을 검사합니다.
8. Synthesizer가 진행 요약과 최종 결과를 사용자에게 반환합니다.

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> planning
    planning --> running
    running --> waiting_approval: 승인 필요
    waiting_approval --> running: 승인
    waiting_approval --> cancelled: 거절 또는 취소
    running --> verifying
    verifying --> running: 보완 필요
    verifying --> completed: 완료 조건 충족
    queued --> cancelled
    planning --> failed
    running --> failed
    running --> interrupted: 앱 재시작
    failed --> queued: 안전한 재시도
    completed --> [*]
    cancelled --> [*]
    interrupted --> [*]
```

프로세스가 재시작되면 JSON에 기록된 Run 상태는 읽을 수 있지만, 현재 MVP의 인메모리 promise나 실행 중인 자식 프로세스를 그대로 복원할 수는 없습니다. 초기화 단계는 활성 Run과 Task를 `interrupted`로 정규화하고 `run.interrupted` 이벤트를 기록합니다. 취소 요청이 이미 기록돼 있으면 `cancelled`로 마무리합니다. 어느 경우에도 자동 실행하지 않으며, 사용자가 결과물과 외부 부작용을 검토한 뒤 새 실행을 시작해야 합니다.

## 5. 핵심 도메인 객체

| 객체 | 의미 |
| --- | --- |
| Project | 대화, 파일, 정책과 예산을 묶는 최상위 작업 공간 |
| Thread | Chat 또는 Work 대화 문맥 |
| Message | 사용자·Agent·도구 메시지와 표시용 메타데이터 |
| Run | 한 번의 Work 목표 실행과 전체 상태 |
| Task | Run을 구성하는 경계가 분명한 하위 작업 |
| AgentAttempt | 특정 Task에 대한 한 번의 모델·Worker 실행 |
| Artifact | 문서, 코드, 데이터 등 검토 가능한 결과물 |
| Event | 진행, 도구 호출, 승인, 오류와 상태 전이 기록 |
| Approval | 위험한 작업에 대한 요청, 범위, 결정과 결정자 기록 |
| ProviderInvocation | 공급자, 모델, usage, latency, 비용과 request ID 기록 |
| Budget | 전체·프로젝트·Thread·Run 단위의 한도와 사용량 |

ID는 저장 구현에 종속되지 않는 문자열로 만들고 시간은 timezone을 포함한 ISO 8601 UTC 값으로 저장합니다. 이렇게 해야 JSON에서 PostgreSQL로 옮길 때 외부 식별자와 API 계약을 유지할 수 있습니다.

## 6. Provider Gateway

### 공급자 구분

| Adapter | 용도 | 인증·과금 경계 |
| --- | --- | --- |
| Local OpenAI-compatible | 민감 데이터, 기본 저비용 작업, 사내 모델 | 사내 endpoint와 별도 회전 키 |
| OpenAI Responses/API | 복잡한 계획, 검증, 필요한 고급 capability | ChatGPT Plus가 아닌 OpenAI API 프로젝트 |
| Gemini native API | 공급자 다변화, 모델별 장문·멀티모달 capability | Google AI Pro가 아닌 Gemini API 프로젝트 |
| Codex Worker | 코드·저장소 중심 전문 작업 | 지원되는 ChatGPT 플랜의 Codex 사용 한도 또는 별도 설정 |

ChatGPT Plus와 API는 별도 결제 체계입니다. [OpenAI 공식 결제 안내](https://help.openai.com/en/articles/9039756-managing-billing-settings-on-chatgpt-web-and-platform)를 기준으로 구성합니다. Google AI Pro 혜택과 Gemini API billing도 분리해 다룹니다. [Google AI Pro 혜택](https://support.google.com/googleone/answer/14534406), [Gemini API billing](https://ai.google.dev/gemini-api/docs/billing)

Gemini는 OpenAI 호환 endpoint도 제공하지만 해당 호환 계층에는 기능 차이가 있을 수 있습니다. 신규 production adapter는 native API를 우선하고, 공통 SDK를 이용한 초기 연결이 필요할 때만 호환 계층을 사용합니다. [Gemini OpenAI 호환 안내](https://ai.google.dev/gemini-api/docs/openai)

### 공통 계약

Gateway는 최소한 다음 정보를 정규화합니다.

```text
ProviderConfig
  kind, baseUrl, endpointPaths, authRef, tlsPolicy, timeouts

ModelProfile
  modelId, contextWindow, maxOutput
  modalities, tools, structuredOutput, streaming, reasoning
  priceVersion, tokenPrices, toolPrices
  rateLimits, qualityScore, latencyScore, dataPolicy

GenerationRequest
  messages, tools, responseSchema, maxOutput
  dataClass, projectId, runId, budgetId

GenerationResult
  text, toolCalls, finishReason
  usage(input, output, cached, reasoning, measuredOrEstimated)
  requestId, latency, estimatedCost, actualCost
```

공통 최소 기능만 남기는 방식은 피합니다. Canonical request/result에 adapter별 extension을 두어 OpenAI의 Responses 도구, Gemini 고유 기능, 로컬 서버의 추가 옵션을 잃지 않게 합니다.

### 진단, 저장된 health와 회로 차단

공급자 상태 확인은 설정 확인과 실제 네트워크 진단을 분리합니다.

1. `POST /api/providers/diagnostics`만 각 adapter의 `readiness({ probe: true })`를 호출합니다.
2. latency, 확인 시각, 상태와 redaction된 상세 결과를 JSON 저장소에 upsert합니다.
3. `GET /api/bootstrap`과 일반 화면 로딩은 네트워크 probe를 수행하지 않고 마지막 저장 결과를 사용합니다.
4. 구성은 됐지만 저장된 진단 결과가 없거나 현재 모델과 맞지 않으면 `degraded`로 표시합니다.
5. 성공한 명시적 진단은 해당 공급자의 회로 차단 상태도 초기화합니다.

Provider Gateway의 회로 차단기는 재시도 가능한 공급자 실패가 연속 3회 발생하면 열리고 60초 동안 호출을 빠르게 거절합니다. 정상 호출은 실패 횟수를 초기화하며, 사용자 취소·정책 오류·클라이언트 4xx는 연속 실패 횟수에 포함하지 않습니다. 이 상태는 현재 프로세스 메모리에만 있으므로 앱 재시작 뒤 유지되는 health snapshot과는 별개입니다.

### 로컬 endpoint capability probe

로컬 서버가 OpenAI-compatible이라고 해도 다음을 자동으로 가정하지 않습니다.

- base URL에 API 버전 path가 이미 포함되었는지
- 모델 목록 endpoint가 구현되었는지
- streaming이 표준 SSE 종료 의미를 따르는지
- tool call ID와 인자 형식이 호환되는지
- JSON schema 또는 JSON mode를 지원하는지
- usage token 값이 존재하고 정확한지
- 취소, timeout, concurrency와 429 응답이 정상인지

운영자가 실제 경로를 설정하고, 비밀이 없는 canary 요청으로 capability를 측정해 `ModelProfile`에 기록합니다. usage가 없으면 추정할 수 있지만 반드시 `estimated`로 표시합니다. 검증되지 않은 모델은 라우팅 후보로 자동 활성화하지 않습니다.

## 7. 비용·사용량 기반 라우팅

라우팅은 LLM의 자유 판단이 아니라 정책 엔진이 수행합니다.

현재 MVP는 각 호출의 입력·출력·전체 token과 환경 설정 단가로 계산한 예상 비용을 저장하고, bootstrap 응답에서 전체 합계와 공급자별 요청 수·전체 token·예상 비용을 제공합니다. 이 값은 관측·표시용이며 전역·프로젝트·Thread·Run의 누적 예산을 예약하거나 초과 호출을 hard stop하지는 않습니다.

### 1단계: hard filter

- 민감·제한 데이터는 local-only 후보만 남깁니다.
- 필요한 vision, tool calling, structured output, context length를 지원하지 않는 모델을 제거합니다.
- 현재 설정 기준 readiness가 실패한 후보는 제거하고, 열린 circuit은 Gateway에서 호출 전에 거절합니다. 저장된 진단 health는 UI 관측 정보이며 라우팅 source of truth는 아닙니다. quota와 누적 예산 hard filter는 다음 단계의 목표입니다.
- 사용자나 프로젝트가 금지한 공급자를 제거합니다.

hard filter 결과가 비면 fail closed합니다. 특히 민감 데이터를 클라우드 fallback으로 보내지 않습니다.

### 2단계: 점수화

초기 점수의 예시는 다음과 같습니다.

```text
quality fit       35%
reliability       20%
latency fit       15%
cost efficiency   15%
quota headroom    10%
locality/privacy   5%
```

작업 유형에 따라 가중치를 바꿉니다. 단순 분류와 요약은 로컬 또는 저비용 모델을 우선하고, 복잡한 계획과 비가역 작업 검증은 더 강한 모델을 우선합니다. OpenAI의 현재 모델 역할과 가격은 [공식 모델 카탈로그](https://developers.openai.com/api/docs/models)처럼 변경 가능한 외부 정보이므로 코드 상수 대신 versioned catalog로 관리합니다. Gemini도 [공식 가격 문서](https://ai.google.dev/gemini-api/docs/pricing)를 기준으로 버전을 남깁니다.

### 3단계: 예약과 정산 목표 — 현재 미구현

1. 입력 token 추정치, 최대 출력, tool 비용으로 최악의 예상 비용을 계산합니다.
2. Run 예산에서 예상 비용을 예약합니다.
3. 응답의 measured usage로 실제 비용을 계산합니다.
4. 예약을 해제하고 실제 비용을 ledger에 반영합니다.
5. 가격 버전, 모델 snapshot, 공급자 request ID와 measured/estimated 여부를 함께 저장합니다.

위 5단계는 versioned 가격 catalog와 누적 usage ledger를 도입할 때 구현할 목표입니다. 현재는 호출별 예상 비용 기록과 공급자별 집계까지만 구현되어 있으며, 누적 예산 hard stop으로 오인하면 안 됩니다.

### 4단계: 재시도와 승격

- timeout, 429, 일시적 5xx만 제한된 횟수로 재시도합니다.
- 인증 실패, 잘못된 요청, 정책 차단을 다른 공급자로 무한 fallback하지 않습니다.
- 저비용 모델이 schema 또는 검증 기준을 통과하지 못할 때만 한 단계 승격합니다.
- 모델 호출 재시도와 도구의 외부 부작용 실행을 분리합니다. 도구에는 idempotency key가 필요합니다.

## 8. 현재 JSON 저장소

현재 Ari JSON schema v4는 기존 aggregate와 함께 별도 versioned
`ProviderConnection`, `ForgeConnection`, `ModelProfile`, `RuntimeProfile`,
`AgentDefinition`, `AgentSession`, `WorkspaceBinding` collection을 둡니다.
실제 파일 content는 JSON에 넣지 않고 workspace에 두며, 모든 영속 변경은
같은 atomic mutation 경계를 통과합니다. Forge credential 원문은 JSON에
넣지 않고 OS 계정에 묶인 비밀 저장소의 reference만 보존합니다.

Forge write 실행은 브라우저가 credential이나 임의 command를 보내는 구조가
아닙니다. Web Gateway는 완료된 Work에 대해 exact action과 payload hash를
준비하고 사용자의 R2 승인을 받은 뒤, authenticated loopback Agent Host RPC에
connection ID/revision과 action만 전달합니다. Agent Host가 Registry revision을
다시 검사하고 Windows DPAPI credential을 직접 해제합니다. 현재
credential-isolated Git push transport와 merge/deploy/delete는 fail-closed로
비활성화되어 있습니다.

JSON 저장소는 Repository 인터페이스 뒤에 둡니다. Route Handler나 Agent가 직접 파일을 열지 않게 해야 이후 저장 구현을 교체할 수 있습니다.

권장 인터페이스 경계는 다음과 같습니다.

- `ProjectRepository`
- `ThreadRepository`
- `RunRepository`
- `ArtifactRepository`
- `EventRepository`
- `UsageRepository`
- `ApprovalRepository`

JSON 구현은 다음 규칙을 지켜야 합니다.

- process-local mutex로 같은 aggregate의 쓰기를 직렬화합니다.
- 임시 파일에 완전한 JSON을 쓴 뒤 rename하는 atomic replace를 사용합니다.
- 저장 전 schema validation을 수행합니다.
- schema version과 migration version을 저장합니다.
- append 성격의 이벤트에는 단조 증가 sequence 또는 고유 event ID를 둡니다.
- 알 수 없는 필드는 가능한 한 보존하고 손상된 파일은 덮어쓰지 않습니다.
- 백업 없이 자동 복구를 가장한 데이터 삭제를 하지 않습니다.

### JSON 저장소의 한계

- 여러 프로세스 사이의 트랜잭션과 lock을 제공하지 않습니다.
- 검색, 정렬, 집계가 데이터 크기에 따라 느려집니다.
- 동시에 여러 aggregate를 원자적으로 갱신하기 어렵습니다.
- 장기 실행 작업의 lease, heartbeat와 exactly-once에 가까운 처리가 어렵습니다.
- 파일시스템 권한 밖의 암호화·감사 기능을 제공하지 않습니다.

따라서 Next.js 인스턴스를 두 개 이상 실행하거나 네트워크 파일시스템에서 JSON을 공유하지 않습니다.

### 8.1 AC-02A SQLite strangler

AC-02A는 JSON을 즉시 제거하거나 dual-write하지 않는다. 별도 Agent Host가 다음 새 control state만 SQLite WAL schema v1에서 소유한다.

- scheduler sole-writer lease와 증가하는 epoch
- durable queue의 claim/retry/timeout recovery
- versioned aggregate state와 transactional outbox
- method-scoped idempotency key와 canonical payload hash
- JSON v4 dry-run/commit/rollback migration snapshot

Web Gateway는 `ARI_AGENT_HOST_URL`의 loopback origin에 bearer token으로 RPC를
호출한다. token, DB 절대경로와 process environment는 browser 응답에 포함하지
않는다. Ari JSON v4는 typed migration/cutover가 완료될 때까지 source of truth와
rollback 기준선으로 유지한다. AC-02A 당시 v3 source는 Ari Store가 v4로
명시적으로 migration한 뒤에만 현재 Agent Host preflight에 전달한다.

## 9. 인프로세스 Dispatcher

현재 dispatcher는 하나의 프로세스 안에서 `ARI_MAX_PARALLEL_AGENTS`만큼 Task를 실행합니다.

필수 동작은 다음과 같습니다.

- 프로젝트와 Run별 동시성 제한
- 우선순위와 FIFO의 예측 가능한 조합
- `AbortSignal` 기반 취소
- timeout과 circuit breaker
- Task attempt별 idempotency key
- 실행 시작·완료·실패 이벤트 기록

프로세스 종료 시 인메모리 queue는 사라집니다. JSON에 남은 활성 Run과 Task는 앱 초기화 때 `interrupted`로 정규화되고 자동 실행되지 않습니다. 이는 이미 수행한 외부 부작용을 반복하지 않기 위한 현재의 fail-safe이며, 안전한 자동 재개는 영속 queue, lease와 idempotency가 준비된 뒤의 기능입니다.

## 10. PostgreSQL 전환 경계

PostgreSQL로 옮길 때 API와 도메인 객체를 바꾸는 대신 Repository 구현을 교체합니다.

| 현재 JSON 개념 | PostgreSQL 대상 |
| --- | --- |
| Project/Thread/Message aggregate | `projects`, `threads`, `messages` |
| Run/Task/Attempt | `runs`, `tasks`, `agent_attempts` |
| append event | `run_events`와 Run별 sequence |
| Provider usage ledger | `provider_invocations`, `usage_ledger` |
| Approval | `approvals`와 immutable decision record |
| Artifact metadata | `artifacts`; 큰 파일은 별도 object/file store |

전환 요구사항은 다음과 같습니다.

- JSON ID와 timestamp를 그대로 유지합니다.
- migration tool은 dry-run, row count, checksum과 rollback 가능한 백업을 제공합니다.
- Run 상태 변경과 event append를 한 transaction으로 처리합니다.
- optimistic concurrency version으로 중복 업데이트를 감지합니다.
- JSON 저장소와 PostgreSQL에 장기간 dual-write하지 않습니다. 짧은 검증 창 뒤 단일 source of truth를 선택합니다.

## 11. 외부 Queue와 Worker 전환 경계

오케스트레이터는 구현체가 아닌 `JobDispatcher` 계약에 의존합니다.

```text
enqueue(task, idempotencyKey)
claim(workerId, leaseDuration)
heartbeat(jobId, leaseToken)
complete(jobId, resultRef)
fail(jobId, error, retryClass)
cancel(jobId)
```

외부 queue로 전환할 때 다음을 추가합니다.

- lease와 heartbeat 기반 고아 작업 회수
- exponential backoff와 dead-letter 상태
- 공급자·모델별 concurrency와 rate limit bucket
- transactional outbox로 DB 상태와 enqueue 사이의 유실 방지
- 동일 idempotency key의 중복 외부 부작용 차단
- UI가 reconnect해도 이어지는 영속 event stream

Queue 제품은 운영 요구가 확인된 뒤 선택합니다. PostgreSQL 기반 job queue와 Redis 기반 queue 모두 가능하지만, 도메인 계층이 특정 제품 타입을 노출하지 않아야 합니다.

## 12. 샌드박스 전환 경계

현재 MVP의 `WorkspaceExecutor`는 허용된 로컬 workspace 안에서 실행되며 강한 보안 경계가 아닙니다. 향후 `ExecutionBackend` 구현을 컨테이너 또는 VM으로 교체합니다.

계약에 포함할 항목은 다음과 같습니다.

- immutable input snapshot과 출력 artifact 경로
- CPU, 메모리, 시간, 프로세스 수와 디스크 quota
- 기본 차단된 네트워크와 작업별 allowlist
- read-only source mount와 별도 writable output
- 최소 범위의 단기 secret 주입과 종료 시 폐기
- stdout/stderr 크기 제한과 secret redaction
- cancel, cleanup, exit status와 resource usage

샌드박스가 추가되기 전에는 신뢰하지 않는 저장소·파일·명령을 자동 실행하지 않습니다. 단순한 경로 검사나 command allowlist는 방어 계층이지만 샌드박스를 대신하지 못합니다.

## 13. 전환을 촉발하는 조건

| 신호 | 필요한 전환 |
| --- | --- |
| 두 개 이상의 App/worker 프로세스가 필요함 | JSON에서 PostgreSQL로 전환 |
| 재시작 후 자동·안전한 Work 재개가 필요함 | PostgreSQL + 영속 queue + lease |
| 여러 사용자가 같은 서버를 사용함 | 인증·권한·tenant 분리 + PostgreSQL |
| 장시간 또는 대량 병렬 작업이 많아짐 | 외부 queue와 독립 worker |
| 신뢰하지 않는 코드나 파일을 실행함 | 컨테이너/VM sandbox를 먼저 도입 |
| LAN/인터넷 공개가 필요함 | reverse proxy, TLS, 인증, CSRF/SSRF 방어, 비밀 저장소 |

저장소, queue, 샌드박스를 한 번에 바꿀 필요는 없지만, 다중 프로세스 운영 전에 PostgreSQL과 영속 dispatcher가 먼저 준비되어야 합니다.
