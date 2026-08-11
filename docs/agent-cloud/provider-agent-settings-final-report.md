# Provider / Agent Settings 구현 보고서

## 결론

Orca의 Settings를 그대로 복제하지 않고, Ari가 **브라우저에서 서버 PC의 Provider와 CLI Runtime을 관리하는 제품**이라는 차이를 기준으로 다시 설계했다. 현재 배포 범위는 Web Gateway와 브라우저가 동일 장비의 loopback origin을 사용하는 구성이다. 기존 Registry 개발자 폼과 무반응 항목을 제거하고, `공급자 및 Agent`, `일반`, `라우팅 및 개인정보`, `데이터`, `시스템`의 5개 영역을 가진 Settings control center로 교체했다.

`공급자 및 Agent`는 사용자 등록 연결만 보여주는 master-detail 화면이다. 환경변수 호환 seed는 사용자 인증을 거쳐 등록한 연결처럼 표시하지 않는다. 공급자 행 전체를 선택해 이름, endpoint, 활성 상태, credential 교체, model catalog를 다시 점검하고 편집할 수 있다. Agent는 별도 탭에서 역할과 모델 정책을 편집한다.

### 2026-08-10 specialist 역할 확장

- Settings에서 `Architecture Agent`와 `Test Agent` system template을 복제해 사용자 Agent로
  구성할 수 있다. 각 Agent는 등록된 Provider/Runtime과 모델을 auto/manual로 선택하며 선택
  revision은 Work plan 승인 전에 고정된다.
- interactive Work planner, clarification, revision schema는 `architect`와 `tester`를 정식
  specialist role로 허용한다. 독립 task는 오케스트레이터 concurrency 범위에서 병렬 실행되고
  진행 event와 Agent/provider/model provenance가 기존 task history에 보존된다.
- Architecture Agent는 설계 검토를 담당하며 구현 변경을 주장하지 않는다. Test Agent는 테스트
  계획 및 제공된 실행 증거를 검증한다. 직접 실행 증거가 없는 경우 테스트를 실행했다고 표현할
  수 없다. 쓰기 및 임의 shell 권한은 이번 변경으로 확대하지 않았다.
- 이 2026-08-10 slice 당시 `deployer`, `usage-monitor`, `synthesizer`, `custom`은 실행 준비
  중이었다. 이후 Usage Monitoring과 Deployment Readiness는 별도 안전 계약으로 활성화됐다.
- 승인된 production 배포 뒤 실제 Settings에서 Planning/Test/Architecture template과
  Test/Architecture 역할의 선택 가능 상태를 확인했다. 당시 Deployer/Usage Monitor는 비활성
  사유를 포함해 차단됐고, 검증 폼은 저장하지 않아 사용자 Agent 설정은 변경하지 않았다.

### 2026-08-11 Usage Monitoring 역할 확장

- Settings의 `Usage Monitoring Agent` system template을 복제해 등록된 Provider/Runtime과 모델을
  자동 또는 수동으로 선택할 수 있다. exact revision/provider/model/reasoning은 다른 specialist와
  같은 승인 전 고정 계약을 사용한다.
- Agent에는 서버가 Project 소유권으로 필터링한 bounded aggregate snapshot만 전달한다. 대화 이력,
  원래 objective, 승인 피드백, dependency 결과, 경로와 Thread/Run/Task ID는 전달하지 않는다.
- Provider/model/Agent breakdown은 각각 50행으로 제한한다. 실제 측정 source가 없는 token/cost
  총계는 필드를 생략하고 unavailable count를 보존한다.
- snapshot 준비 실패는 Provider 호출 전 fail closed한다. workspace, shell, Git, browser와 외부 쓰기
  권한은 추가하지 않았다. 이 slice 당시 Deployer/Synthesizer/custom 역할은 실행 준비 중이었다.
- Usage Monitoring은 interactive Work와 Scheduled Work에 연결됐다. 예약 생성·재고정은 exact
  Agent/package/provider/model/runtime/reasoning/permission binding을 캡처한다.
- production 배포 뒤 실제 Settings에서 Usage Monitoring template과 선택 가능한 역할, 실행 연결
  설명과 활성 등록 버튼을 확인했다. 설정을 저장하지 않아 사용자 Agent 수는 그대로 유지됐다.
  1280×720 dialog/page 가로 overflow와 console warning/error는 모두 0이었다.
- 당시 예약 editor는 Research/Coder/Test/Architecture/Usage/Analyst 6개 역할을 제공하며 격리
  production Playwright desktop/768px/360px 9/9가 접근성, overflow, CRUD/rebind/conflict를 통과했다.
  현재 코드는 Deployment Readiness를 더한 7개 역할이며 production Playwright 9/9가
  desktop/768px/360px에서 역할 선택·payload·CRUD/rebind/conflict와 접근성·overflow를 통과했다.

## Orca 점검과 Ari에 적용한 부분

Orca는 Provider API registry라기보다 다수의 터미널 Agent를 설치·감지하고 계정, host, 명령, 권한과 실행 상태를 관리하는 Desktop CLI runtime manager에 가깝다. Ari에는 다음 제품 원칙을 적용했다.

- API Provider와 CLI Runtime을 먼저 구분하고, 타입을 고른 뒤에만 해당 인증 화면을 표시한다.
- `패키지`, `계정 인증`, `model catalog`, `실제 dispatch`를 별도 상태로 표시한다. 실행 파일 하나를 찾았다는 이유만으로 준비 완료로 표시하지 않는다.
- 모델과 추론 강도는 인증된 서버 연결에서 발견한 뒤 선택한다. 공급자가 반환하지 않은 추론 강도를 UI에서 만들어내지 않는다.
- 연결과 Agent 정책을 분리한다. 연결을 끄거나 제거하면 이를 사용하는 활성 Agent를 서버가 검사하고, 조용한 정책 파손을 거부한다.
- 상태는 색상에만 의존하지 않는 텍스트 badge로 표시하고, 한 화면에는 하나의 주 작업만 강조한다.
- Orca의 임의 CLI 실행 방식을 Web에 그대로 노출하지 않는다. 현재는 Ari가 소유한 adapter manifest의 타입과 검토 가능한 공식 명령만 표시한다.

현재 구현은 Orca의 모든 CLI, remote host/WSL, account switcher, plugin lifecycle과 동등하지 않다. Ari에서 실제 adapter와 진단 계약이 있는 4개 API와 4개 CLI만 정직하게 노출한다.

## Provider 등록과 실제 실행 범위

| 타입 | 등록과 진단 | 현재 Chat dispatch |
| --- | --- | --- |
| 사내/OpenAI 호환 API | 이름, Base URL, 선택 Bearer token, `/models` 점검 | OpenAI-compatible adapter |
| OpenAI API | 고정 공식 origin, API key, model catalog | Responses adapter |
| Gemini API | 고정 공식 origin, API key, model catalog | Gemini native adapter |
| Anthropic API | 고정 공식 origin, API key, model catalog | Messages adapter |
| Codex CLI | 서버 설치·로그인·catalog 단계 진단 | Codex worker adapter |
| Antigravity CLI | 서버 설치·로그인·catalog 단계 진단 | Antigravity worker adapter |
| Gemini CLI | 설치·계정·catalog 등록 진단 | 등록 전용, AC-03 adapter 필요 |
| Claude Code | 설치·계정·catalog 등록 진단 | 등록 전용, AC-03 adapter 필요 |

연결이 `enabled`라는 이유만으로 라우팅되지 않는다. HTTP Provider는 `health=ready`, CLI Runtime은 `availability=ready`, manifest는 `dispatchSupport=ready`여야 Gateway와 Agent 수동 모델 후보에 들어간다. 한 연결의 probe 실패는 다른 catalog 항목을 실패시키지 않는다.

### Settings에서 Composer와 실제 호출까지

- `/api/bootstrap`과 `/api/settings`는 진단용 Gateway 목록과 별도로, 사용자 등록·활성·ready 연결에서 실제 Chat adapter가 처리할 수 있는 `modelCatalog`만 반환한다.
- Composer는 이 catalog만 사용한다. 환경변수 호환 seed, 미등록 built-in adapter, 비활성/삭제/연결 실패 모델은 표시하지 않는다. Demo는 `ARI_DEMO_MODE=true`이고 사용자 실행 catalog가 비어 있을 때만 실제 호출이 아님을 명시해 노출한다.
- 각 catalog 모델은 지원 mode와 Provider 최대 민감도를 함께 가진다. 등록된 공급자와 모델은 현재 Project 정책과 맞지 않아도 목록에서 숨기지 않고 비활성 상태와 사유를 표시한다. 실제 선택 후보에서는 제외하며, 서버도 같은 조건을 `409` preflight로 다시 검증한다.
- Settings에서 연결별 `공개`, `내부`, `기밀` 허용 등급을 편집한다. 기존 사용자 Provider/Runtime v1은 원본 JSON backup을 먼저 남긴 뒤 v2 `internal`로 한 번만 이관하며, 저장 정책은 실제 HTTP/CLI adapter descriptor까지 전달된다.
- 메시지 API는 Project 저장 등급만 사용하고 strict body에서 `sensitivity` override를 거절한다. 따라서 브라우저나 직접 HTTP 요청이 내부 Project를 공개 데이터로 위장할 수 없다.
- 모델과 추론 강도를 바꾸면 Composer가 정확한 `preferredProvider`, `preferredModel`, `reasoningEffort`를 메시지 API에 보낸다. Gateway도 adapter readiness catalog 밖 모델을 실제 호출 전에 거절한다.
- 사용자 선택이 없으면 Main Agent 정책, 등록 catalog 순으로 기본값을 결정한다. 명시적인 Composer 선택은 우선 유지하며 `Main Agent/자동 기본값 사용`으로 그 override를 해제할 수 있다.
- 등록/수정/비활성/삭제와 Agent 정책 저장 직후 Settings 내부 catalog와 메인 bootstrap을 다시 읽는다. Settings를 닫을 때도 한 번 더 동기화하므로 서버 재시작 없이 반영된다.
- 성공 응답에는 실제 Provider/model/reasoning과 versioned `executionSnapshot`을 저장한다. Agent 정책이 실제로 기본 모델을 선택한 호출에만 Agent ID/revision을 기록하며, Composer 직접 선택을 Agent 실행으로 오기록하지 않는다.
- Provider 하나의 credential/adapter/readiness 오류는 해당 항목에만 격리한다. 실패한 assistant 메시지는 generic 문구 대신 중앙 redaction을 거친 실제 오류를 우선 표시한다.

## Web 인증과 credential 경계

API 등록은 `연결 확인`과 `저장`을 분리한 staged commit이다.

1. 브라우저가 loopback same-origin prepare endpoint에 새 credential을 set-only로 전달한다.
2. 서버가 실제 endpoint와 model catalog를 점검한다.
3. 성공한 setup만 15분 제한의 암호화된 임시 상태로 보관하고 브라우저에는 opaque token만 반환한다.
4. 저장 시 서버가 다시 연결을 점검하고 Provider metadata와 선택 모델을 하나의 Registry mutation으로 반영한다.
5. Registry 반영 실패 시 새 secret을 제거하며, 성공 후에만 교체 전 secret을 폐기한다.

Windows에서는 DPAPI `CurrentUser`로 암호화한 blob만 저장한다. 저장된 credential 원문은 다시 표시하거나 GET으로 반환하지 않는다. raw credential은 Registry JSON, public DTO, 로그, 오류와 audit field에 포함하지 않는다. Provider/Runtime의 확장 metadata나 `secretRef` 안에 중첩된 credential-shaped key도 schema가 재귀적으로 거부한다. 암호화 저장소를 사용할 수 없는 OS에서는 credential 입력 자체를 비활성화하고 이유를 표시한다.

Next 개발 서버가 내부 `Request.url` host를 `localhost`로 정규화하더라도 브라우저가 실제로 사용한 검증된 loopback `Host`와 `Origin`을 비교한다. 따라서 `127.0.0.1` same-origin 요청을 잘못 차단하지 않으면서 hostile Host, forwarded host와 origin 불일치는 계속 거부한다.

CLI 인증은 Codex, Gemini, Claude Code, Antigravity 각 CLI의 계정 저장소가 소유한다. Ari는 token이나 cookie를 복사하지 않는다. 현재 화면은 서버 PC의 실행 위치와 설치·로그인 명령, 공식 문서, 상태 재확인을 제공하지만 명령을 자동 실행하지 않는다.

Windows CLI 실행은 모든 진단·Runtime probe·실제 adapter가 공용 server-owned resolver를 사용한다. `PATH`의 디렉터리 우선순위를 보존하고 `.exe`/`.cmd`만 허용하며, PowerShell wrapper·상대 경로·타입과 다른 bare command를 거부한다. 공식 npm `.cmd` shim은 shell로 넘기지 않고 package identity와 bin containment를 검증한 뒤 `node.exe`로 직접 실행하므로 prompt나 모델명의 shell 재해석을 막는다.

## 향후 Web 설치와 plugin 계약

Web 안에서 설치와 대화형 로그인을 완료하려면 AC-03 Agent Host 작업이 필요하다. 브라우저가 임의 shell command를 보내는 구조는 허용하지 않는다.

- 요청 입력은 `adapterManifestId + 고정 version`이며 manifest는 publisher, 지원 OS/architecture, package source, checksum/signature, install/update/remove recipe와 probe를 가진다.
- 설치·업데이트·제거는 `awaiting-approval`을 거치는 durable Host job으로 실행하고, 취소·만료·재시도와 redacted log를 저장한다.
- OAuth/device flow는 Host가 시작하고 Web에는 verification URL, 일회용 code와 만료 시각만 전달한다.
- PTY가 필요한 로그인은 제한된 terminal session으로 제공하며, 종료 후 CLI credential을 Ari Registry에 복제하지 않는다.
- 재시작 후에도 `created -> awaiting-approval -> installing/authenticating -> waiting-user -> discovering -> ready/failed/cancelled/expired` 상태를 복구한다.

이 계약이 구현되기 전에는 `Ari에서 설치됨` 또는 `인증 완료`를 성공한 척 표시하지 않는다.

## Agent 설정

- 역할: Main, 기획, 리서치, 코드 구현, 테스트, 아키텍처, 배포, 사용량 모니터링, 분석, 품질 점검, 결과 종합, 사용자 정의.
- 모델 정책: 결정론적 자동 선택 또는 실행 가능한 Provider/Runtime과 모델 수동 고정.
- 모델 세부값: 공급자가 확인한 추론 강도, 같은 공급자 fallback 또는 정책 재선택.
- 권한: 승인 요청, 나 대신 승인, 전체 권한과 Workspace 없음/읽기 전용.
- 실행 한도: 동시성, timeout, retry.

수동 정책은 모델 ownership, 연결 활성 상태, 실제 dispatch 지원, Runtime 역할과 capability, reasoning 지원을 서버에서 다시 검증한다. 고급 instruction/tool allowlist/budget을 가진 기존 Agent를 단순 editor로 열어 조용히 축약하지 않고, 향후 Agent Studio가 필요하다는 이유와 함께 편집을 차단한다.

## UI / UX 결과

- 고정된 Settings sidebar와 독립 스크롤 content, 명확한 section header와 하단 저장 상태를 적용했다.
- Settings category header를 한 줄 위계로 압축하고 Provider 내부의 중복 대형 제목을 제거했다. 상태나 저장 작업이 없을 때 비어 있던 global footer는 렌더하지 않으며, Provider workbench가 남은 세로 공간을 채운다.
- Provider/Agent 탭, 검색 가능한 등록 목록, 한 항목에 집중하는 editor와 명시적인 취소·닫기·삭제 동작을 제공한다.
- API와 CLI에 서로 다른 인증 화면을 사용한다. CLI 화면은 서버 위치, package/auth/catalog 상태, 공식 명령과 dispatch 지원을 한 흐름에서 보여준다.
- desktop은 넓은 master-detail editor를 사용하고, 1180px 이하는 목록과 editor를 오가는 single-pane으로 전환한다. editor 본문만 스크롤하며 취소·등록·저장 action bar는 처음부터 viewport 안에 고정한다.
- 공급자와 모델 검색은 icon과 input을 하나의 2열 control로 구성해 360px까지 줄바꿈하지 않는다.
- tab 화살표/Home/End, roving focus, dialog focus/ESC/restore, 비동기 처리 중 inert 상태와 screen-reader label을 적용했다.
- dark/high-contrast와 글자 확대에서도 layout과 명암을 유지한다. 구현되지 않은 영어 선택은 `Phase 5` disabled 상태로 표시한다.
- compact Ari 화면의 설정 진입은 `햄버거 -> 사이드바 -> Ari 설정`의 기존 사용자 경로를 유지한다.

## 자동 검증

- `npm run check`: 성공
  - secret scan, TypeScript, Agent Host build, 전체 ESLint
  - Vitest 23 files / 130 tests
  - Next production build
  - Agent Host/Gateway restart recovery gate
- Provider/Registry·실제 dispatch 집중 검증: 등록 Adapter fixture, exact model/reasoning, sensitivity/mode preflight, partial health 포함 성공
- `npm run test:e2e`: 59 passed / 40 intentional skips / 0 failed
  - desktop, 768px tablet, 360px mobile
  - Provider master-detail, CLI package/auth/catalog, Agent 자동·고정 정책, Settings modal, independent scrolling, compact vertical fill, larger text clipping, same-origin/secret 비노출, Axe serious/critical gate
- 최종 정책 보강 뒤 관련 desktop E2E 17/17 재검증, 혼합 모델 테스트를 독립 Project로 격리해 전체 E2E 순서 의존성을 제거했다.
- 알려진 경고: 기존 Next standalone NFT workspace trace 경고. 이번 변경으로 추가된 실패는 아니다.

후속 AC-10G-12 보강에서 startup initialization을 custom server의 loopback self-probe로
옮겨 위 NFT whole-project trace 경고를 제거했다.

### Catalog qualification과 재시작 conformance 보강

- OpenAI-compatible catalog에서 embedding·retrieval·reranking·media·realtime·moderation 전용 모델을 서버 공용 qualification 정책으로 분류한다. 최초 discovery와 정기 Provider probe가 같은 정책을 사용한다.
- Settings는 Chat 후보 수와 제외 수를 구분하고, 제외된 모델 ID와 안전한 사유를 접어 볼 수 있게 표시한다.
- 기존 Registry에 `chat` capability로 잘못 저장된 stale 모델도 Provider Adapter 생성, Composer catalog, Agent 수동 모델 선택의 세 경계에서 다시 차단한다.
- Provider readiness 하나가 응답하지 않아도 5초 후 해당 Provider만 timeout 상태로 정규화하고 다른 Provider catalog는 계속 반환한다.
- 두 Provider와 네 모델을 교차하는 10회 Chat fixture가 선택 Adapter만 호출됐는지, 실제 request model/reasoning, requested/resolved `ExecutionSnapshot`, assistant metadata와 10개 영속 이력을 검증한다.
- 별도 재시작 fixture는 Provider·verified Model·Main Agent를 저장한 뒤 Store·Runtime·Gateway를 새로 만들어 catalog와 Agent 기본값을 복원하고, 실제 stub Adapter dispatch와 다시 연 Store의 assistant provenance까지 검증한다.
- 위 fixture는 외부 네트워크와 사용자 Registry/workspace를 사용하지 않는다. 실제 All4land endpoint의 변경된 11개 Chat 후보·7개 비대화형 제외 예상은 운영 연결에서 `다시 확인`을 눌러 별도로 확인해야 한다.

### 실제 서버 계정 격리 검증

운영 Registry와 workspace를 사용하지 않고 임시 `ARI_DATA_DIR`에서 Ari를 재시작해 다음을 확인했다.

- Codex CLI `0.144.4`: package/login/catalog 모두 `ready`, 모델 8개와 모델별 추론 강도 동기화, 사용자 Runtime 등록과 routing catalog `ready`.
- Antigravity CLI `1.1.3`: package/login/catalog 모두 `ready`, 모델 8개 동기화와 사용자 Runtime 등록.
- 같은 Chat에서 `gpt-5.6-sol/low -> gpt-5.6-terra/medium -> Gemini 3.5 Flash (Low)/auto -> gpt-5.6-luna/auto -> gpt-5.4-mini/low` 순으로 실제 5회 dispatch했다. HTTP, requested/resolved Provider·model·reasoning과 영속 이력은 5/5 일치했다.
- Codex 네 응답은 지시한 marker를 정확히 반환했다. Antigravity는 실행과 provenance는 성공했지만 marker 대신 계획형 문장을 반환하여 의미적 지시 준수는 4/5였다.
- 토큰은 Codex 4회 `cli_reported` 53,755, Antigravity 1회 `estimated` 332, 합계 54,087이었다. 구독 CLI의 USD 비용은 공급자가 보고하지 않아 `측정 불가`이며 0달러로 표시하지 않는다.
- Gemini CLI 실행 파일은 감지되지만 현재 Ari adapter는 등록 전용이고 비대화형 검증 catalog가 없으므로 Composer dispatch 대상으로 광고하지 않는다. Claude Code 실행 파일은 감지되지 않았다.
- 등록/진단 응답에 `apiKey`, `accessToken`, `password`, `secretRef`가 포함되지 않음.

추가로 사용자가 격리 Settings에서 All4land OpenAI-compatible 공급자를 등록하고 외부 API와 CLI를 혼합 검증했다.

- 같은 Chat에서 `All4land b200/minimax-m3/auto -> Codex gpt-5.6-sol/low -> Antigravity Gemini 3.5 Flash (Low)/auto -> All4land b200/qwen-3.6-27b/auto` 순으로 실제 4회 dispatch했다.
- HTTP와 requested/resolved Provider·model·reasoning, assistant 영속 metadata는 4/4 일치했다. All4land와 Codex는 marker 지시를 준수했고 Antigravity는 다시 계획형 문장을 반환했다.
- 이 4회에서 All4land는 `provider_reported` 1,356토큰, Codex는 `cli_reported` 14,764토큰, Antigravity는 `estimated` 364토큰이었다. 입력 15,479, 출력 1,005, 총 16,484토큰이며 USD 비용은 모두 `측정 불가`다.
- All4land catalog에서 발견한 18개 ID 중 실제 Chat 응답까지 검증한 것은 `b200/minimax-m3`, `b200/qwen-3.6-27b` 두 모델이다. 발견됐다는 이유만으로 나머지 모델의 Chat 적합성을 완료 판정하지 않는다.
- 테스트 등록은 OS 계정에 묶인 encrypted secret store와 임시 `ARI_DATA_DIR`에만 저장했으며, credential 원문을 Registry·응답·로그·문서에 기록하지 않았다.

## 남은 경계

> 이 절은 Provider Settings 기준선이 작성된 당시의 잔여 범위를 보존한다. 현재 Work orchestration,
> 역할별 immutable binding과 Antigravity Web Search evidence는 후속 AC-05/AC-10 기준선에서
> 구현·검증됐다. 최신 상태는 `README.md`, `acceptance-matrix.md`와 `work-breakdown.md`를 우선한다.

- Gemini CLI/Claude Code의 실제 dispatch와 브라우저 내 대화형 로그인·설치·PTY는 AC-03 범위다.
- Main Agent가 여러 하위 Agent를 깨우는 immutable Work orchestration은 AC-02D 이후 범위다.
- 현재 Work는 Main, Planning, specialist, Verifier의 exact Agent/model provenance를 Run에 고정한다. 사용자가 활성화한 단일 역할 Planning Agent가 있으면 초기 계획·clarification 재계획·승인 전 계획 수정은 해당 Agent로 실행하고, 최종 종합은 대화창에서 선택한 Main Agent가 유지된다. 전용 Planning Agent가 없을 때만 기존 Main Agent가 계획을 겸하며, 등록된 전용 Agent가 모델/Runtime 정책을 충족하지 못하면 Main으로 가장하지 않고 요청을 차단한다.
- Tester, Architect, Usage Monitor와 Deployment Readiness는 interactive Work DAG에 연결됐다. Deployer는 서버 소유 준비도 snapshot만 받고 workspace/Tool grant가 강제로 제거되는 review-only 역할이며 Scheduled Work에도 연결된다. Synthesizer와 custom 역할은 Registry schema의 확장 대상으로 보존되지만 기본 specialist DAG 실행에는 아직 연결되지 않았다.
- Planning과 Verifier는 `chat + json`, Web Search Research는 `chat + tools` capability를 저장 시점에 검증한다. 수동 모델 목록은 역할 필수 capability가 없는 항목을 이유와 함께 비활성화해 실행 직전 실패를 줄인다.
- remote host/WSL, account 전환, 임의 CLI/plugin marketplace는 안전한 manifest·승인·Host job 없이 추가하지 않는다.
- CLI 토큰은 기계 판독 가능한 telemetry가 있으면 `cli_reported`, 없으면 `estimated` 또는 `unavailable`로 나눠 기록한다. 토큰 출처와 USD 비용 출처를 분리했으며, 구독 CLI가 비용을 보고하지 않으면 비용은 `측정 불가`다.
