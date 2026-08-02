# Ari 단계별 로드맵

> 개정일: 2026-07-15
> 제품 기준선: 현재 ChatGPT Web의 `Chat`과 `Work` 정보구조·핵심 상호작용  
> 상세 격차표: [ChatGPT Web 기능 동등성 감사](chatgpt-parity-audit.md)

> 이 문서는 제품 기능의 장기 방향을 설명하는 기준선이다. 2026-08-02까지 구현된
> Agent Host·Work orchestration·Agent Studio·Managed Tools/Browser의 최신 완료 판정은
> [Agent Cloud 작업 분해](agent-cloud/work-breakdown.md)와
> [수용 기준](agent-cloud/acceptance-matrix.md)을 우선한다.

## 1. 목표와 원칙

Ari는 한 대의 개인 PC에서 실행되는 로컬 우선 개인 업무 에이전트다. 사용자는 브라우저에서 Project를 만들고 `Chat`으로 대화하거나 `Work`로 결과를 맡긴다. Main Agent는 모델, 전문 Agent와 도구를 선택하고, 사용자는 계획·진행·승인·결과·비용을 통제한다.

개정 로드맵은 다음 원칙을 따른다.

1. ChatGPT의 상표와 픽셀을 복제하지 않고 **정보구조, 기능, 상태 전이와 안전 제어의 동등성**을 목표로 한다.
2. 단일 PC 제품에서 실제 사용 가치를 만들기 전에 PostgreSQL이나 분산 Queue부터 도입하지 않는다.
3. 화면에 보이는 control은 실제로 동작하거나, 이유가 설명된 disabled 상태여야 한다.
4. 민감 데이터의 local-only, 비밀 관리, 외부 action 승인과 감사 가능성은 편의 기능보다 우선한다.
5. 파일 읽기·정적 추출과 임의 코드·브라우저·외부 쓰기를 구분한다. 위험한 실행 기능은 Sandbox가 준비되기 전에 공개하지 않는다.
6. 자동 모델 선택을 기본으로 하되 사용자가 요청별 모델, 추론 수준, 비용과 개인정보 경계를 이해하고 override할 수 있게 한다.
7. 완료 여부는 기능 목록이 아니라 E2E, 장애·재시작, 접근성, 보안과 사용량 증거로 판정한다.

## 2. 현재 기준선

현재 Ari는 다음 구조다.

- 단일 사용자·한 대의 Windows PC
- 하나의 Next.js 프로세스
- 로컬 JSON 상태 저장소
- 프로세스 내부 Main Agent와 전문 Agent dispatcher
- Provider Gateway와 비용·민감도 기반 라우터
- 로컬 workspace 디렉터리
- 강한 OS 수준 Sandbox 없음
- Demo Provider가 기본이며 실제 Provider는 별도 설정 필요

### 구현 상태

| 영역 | 상태 | 설명 |
| --- | --- | --- |
| 3-pane ChatGPT형 셸 | 완료(Phase 1) | Project/대화/중앙 Chat·Work/실행 패널과 mobile panel 동작 검증 |
| Project/Thread 생성 | 완료 | 생성·선택·로컬 보존 가능 |
| Project/Thread 관리 | 완료(Phase 1) | rename, pin, archive/restore, delete, move, JSON/Markdown export와 본문 검색 |
| Chat | 부분 | 단일 모델 완료 응답; streaming·stop·retry·edit·branch 없음 |
| Work | 부분 | plan, 승인, 병렬 Task, verifier, synthesizer, cancel과 timeline |
| Work 개입/산출물 | 부분 | 계획 수정·거절·승인은 완료; 실행 steer, action별 승인, Artifact 편집은 후속 단계 |
| Provider/Router | 완료 | local OpenAI-compatible, OpenAI, Gemini, Codex CLI, Demo와 정책 route |
| 진단/회로 차단기 | 완료 | 명시적 probe, 저장 health, retryable failure 회로 차단 |
| 사용량 원장 | 부분 | 호출별 provider/model/task token·예상 비용은 저장; 상세 UI와 예산 stop 없음 |
| 재시작 안전성 | 부분 | 활성 실행을 interrupted로 정규화; 안전한 자동 재개 없음 |
| Settings/Memory/Files | 부분 | Phase 1 Settings/Data Controls 완료; Memory, 첨부, Library는 미구현 |
| Search/Research/Apps | 미구현 | Web Search, Deep Research, Plugin/App이 없음 |
| Scheduled/Notifications | 미구현 | 백그라운드 예약과 알림이 없음 |

Phase 1 상호작용 무결성과 Settings는 2026-07-15 acceptance gate를 통과했다. Phase 2는 자동 시작하지 않으며 다음 단계에서 Chat streaming·stop·메시지 조작을 구현한다.

## 3. 단계 개요

| 우선순위 | 단계 | 목표 | 핵심 결과 |
| --- | --- | --- | --- |
| P0 | 0. 안전 기준선 | 기존 기반과 비밀 경계를 확정 | 회전된 키, 실제 Provider 검증, parity register |
| P0 | 1. 상호작용 무결성과 Settings | 장식 control 제거와 제품 제어면 완성 | CRUD, 검색, Settings, mobile/a11y |
| P0 | 2. Chat 동등성 | 일상 대화를 ChatGPT 수준으로 조작 | streaming, stop, model picker, edit/retry/branch |
| P1 | 3. Project 지식·Memory·Files | 장기 업무 context를 Project에 보존 | Instructions, Sources, Library, Memory, Artifact 기반 |
| P1 | 4. Work·Agent·산출물 | 목표를 검증 가능한 완성 작업으로 수행 | plan revision, steer, action approval, editors, Agent Studio |
| P2 | 5. Search와 Deep Research | 최신 정보와 근거 있는 보고서 작성 | Web Search, citation, source scope, research report |
| P2 | 6. Plugins·Apps·멀티모달 | 승인된 외부 정보와 입력·생성 방식 확장 | Plugin/App directory, read-only sync, voice/image lane |
| P2 | 7. 영속 로컬 비서와 Scheduled | PC 재시작을 넘어 장기·예약 업무 수행 | SQLite, durable jobs, schedules, notifications, budgets |
| P2 | 8. Sandbox와 외부 쓰기 | 코드·브라우저·외부 action을 안전하게 실행 | container/VM, preview/diff, idempotent writes |
| P3 | 9. 선택적 공유·동기화·다중 사용자 | 필요할 때만 서버 제품으로 확장 | auth, sharing, sync, PostgreSQL/외부 Queue |

## 4. 단계 0 — 안전 기준선과 실제 Provider

### 목표

현재 구현을 안전한 출발점으로 고정하고, 비교 기준과 실제 모델 연결을 검증한다.

### 작업

- 대화나 로그에 노출된 기존 Provider 키를 폐기하고 새 키를 발급한다.
- Windows Credential Manager/DPAPI 기반 `SecretProvider`의 최소 버전을 구현한다.
- 사내 local OpenAI-compatible endpoint의 모델 ID, chat, streaming, structured output, tool/vision capability를 진단한다.
- local-only canary가 모든 cloud adapter를 차단하는 통합 테스트를 추가한다.
- [기능 동등성 감사](chatgpt-parity-audit.md)를 parity register로 유지하고 각 항목에 상태, 목표 단계, 검증을 연결한다.
- Demo와 실제 Provider 사용을 모든 관련 화면에서 명확히 구분한다.

### 완료 조건

- 폐기 대상 키가 더 이상 인증에 성공하지 않고 새 키가 브라우저·로그·오류에 노출되지 않는다.
- 실제 local Provider로 최소 Chat 1회와 capability 진단이 통과한다.
- 민감 요청이 local 실패 뒤 cloud로 fallback하지 않는다.
- 기능 상태표와 UI 문구가 실제 구현과 일치한다.

## 5. 단계 1 — 상호작용 무결성과 Settings

### 1A. Dead control 0

- 검색, 활동, 보관함, 설정, 첨부, 프로젝트/대화 `…`, 상단 Project picker를 실제 흐름에 연결하거나 명시적으로 비활성화한다.
- `Ctrl/Cmd+K`, 새 대화, `Esc`, panel toggle 단축키와 안내를 일치시킨다.
- 생성 중 stop처럼 보이지만 누를 수 없는 control과 실제 route에 맞지 않는 `로컬 우선` 문구를 수정한다.
- 모바일 첫 진입에서 sidebar와 inspector가 본문을 동시에 덮지 않게 한다.

### 1B. Project/Thread CRUD와 검색

- Project와 Thread의 `PATCH`, archive/unarchive, `DELETE` API를 추가한다.
- rename, pin, archive, delete confirmation, move to Project와 최근 목록 정렬을 구현한다.
- 제목과 메시지 본문을 찾는 전역 검색을 만들고 Project·상태·모드 필터를 제공한다.
- 삭제·보관·이동이 Run, Artifact, File과 usage reference를 어떻게 처리하는지 명시한다.

### 1C. Settings 허브

탭과 영속 설정 schema를 먼저 만든 뒤 기능 단계에 따라 control을 활성화한다.

- General와 Accessibility
- Providers & Models
- Routing & Privacy
- Agents & Tools
- Personalization와 Memory
- Apps & Plugins
- Notifications
- Usage & Budgets
- Data Controls
- Storage
- Security
- Advanced와 About

초기 활성 범위는 theme/language/timezone, Provider 진단, routing profile, secret 상태, 기본 budget, local-only, export/import, data 위치와 diagnostics다. 아직 구현되지 않은 기능은 `준비 중`과 목표 단계를 표시한다.

### 1D. 데이터 제어와 접근성

- Temporary Chat의 저장·Memory·usage metadata 정책을 정의하고 UI를 만든다.
- Project/Thread JSON·Markdown export와 검증 가능한 import를 제공한다.
- archive/delete all, backup/restore와 보존기간 설정의 위험을 preview한다.
- modal에 dialog semantics, focus trap/restore, `Esc`, screen-reader label을 추가한다.
- 360px, 768px, desktop viewport와 keyboard-only E2E를 추가한다.

### 완료 조건

- 사용자에게 보이는 dead control이 0개다.
- Project/Thread의 create, rename, pin, archive, move, delete와 검색 E2E가 통과한다.
- Settings의 활성 control이 재시작 뒤 유지되고 비밀이 client bootstrap에 포함되지 않는다.
- 모바일과 keyboard-only로 Chat/Work 생성, 검색, Settings, 삭제 확인을 수행할 수 있다.

## 6. 단계 2 — Chat 동등성

### Composer와 모델 선택

- `Auto`, `Local-first`, `Fast`, `Deep` routing profile과 직접 모델 선택을 제공한다.
- 요청별 reasoning 수준, 예상 비용, 개인정보 경계와 fallback 여부를 표시한다.
- Auto 선택 결과에는 선택한 provider/model과 간단한 이유를 확인할 수 있게 한다.
- 첨부와 도구가 아직 불가능한 모델은 composer에서 capability 기반으로 비활성화한다.

### 응답 흐름

- Chat과 Work event를 SSE로 streaming하고 reconnect 후 snapshot부터 복원한다.
- 생성 stop, timeout, retry와 AbortSignal 전파를 구현한다.
- 실패 시 보낸 prompt를 복원하고 같은 모델/다른 모델 retry를 제공한다.
- 사용자 메시지 편집, 응답 재생성, 해당 지점 branch를 지원한다.
- copy, feedback, response export와 로컬 read-aloud hook을 제공한다.
- Markdown/GFM, 표, 수식, syntax-highlighted code, 안전한 link와 citation component를 구현한다.

### 대화 안전성

- Temporary Chat은 history와 Memory에 남기지 않고 정해진 local purge 정책을 따른다.
- Message version과 parent pointer를 저장해 edit/retry/branch provenance를 보존한다.
- Provider가 반환한 raw 오류나 비밀이 message metadata로 노출되지 않게 한다.

### 완료 조건

- 실제 Provider의 첫 token, stop, retry와 reconnect E2E가 통과한다.
- edit와 branch가 원본 대화를 훼손하지 않는다.
- 사용자가 요청 전에 Auto/직접 모델의 비용·privacy 차이를 이해할 수 있다.
- Markdown/code/table/math가 XSS 없이 렌더링된다.

## 7. 단계 3 — Project 지식, Memory, Files와 Library

### Project 제품화

- 이름, 설명, 아이콘, 색상, archive/delete가 있는 Project 홈과 설정을 만든다.
- Project Instructions를 실제 Chat/Work prompt에 적용한다.
- 우선순위를 `안전 정책 → Agent/Skill → Project → Thread/Run → 현재 요청`으로 고정한다.
- Sources 목록에서 파일, 링크, 저장한 응답과 연결 App을 관리한다.
- 대화를 Project로 이동·제거·branch하고 Project 내부 검색을 제공한다.

### Memory

- saved memory와 chat-history reference를 분리한다.
- global/default, project-only, no-memory 정책을 제공한다.
- Memory를 조회·수정·삭제하고 어떤 source가 응답에 사용됐는지 표시한다.
- confidential/local-only context가 다른 Project나 cloud route로 섞이지 않게 격리 테스트를 둔다.

### Files와 Library

- drag/drop, paste, file picker, 업로드 전 preview와 취소를 구현한다.
- 파일명·MIME·size·checksum·owner Project·retention을 저장한다.
- PDF, DOCX, PPTX, XLSX/CSV, TXT/MD, 이미지의 안전한 정적 추출 pipeline을 만든다.
- Library에서 검색·필터·재첨부·preview·download·delete·용량 확인을 제공한다.
- 파일 삭제와 대화/Project 삭제의 retention 관계를 UI에서 설명한다.

### Artifact 기반

- `ArtifactRepository`와 문서, 표, slide, code, image, report, local-site 타입을 정의한다.
- preview, version, diff, download와 source provenance를 제공한다.
- writing/code block을 대화 안에서 편집하고 전체 화면 editor로 열 수 있게 한다.
- 임의 코드 실행은 이 단계에서 활성화하지 않는다.

### 완료 조건

- Project instructions와 project-only memory가 다른 Project에 유출되지 않는다.
- 업로드→추출→질문→Artifact 생성→preview→download→delete E2E가 통과한다.
- duplicate, oversized, unsupported, corrupt file이 명확하게 처리된다.
- 파일과 Artifact checksum, provenance와 version을 추적할 수 있다.

## 8. 단계 4 — Work, Agent Studio와 완성 산출물

### Work 상태 전이

- 목표, 자료, 제약, 산출물 형식과 검토 기준을 intake한다.
- 계획 전에 필요한 clarifying question을 할 수 있게 한다.
- 계획을 승인뿐 아니라 수정 요청, 거절, 재계획, 만료할 수 있게 한다.
- 실행 중 사용자 질문, steer, pause, resume, cancel을 지원한다.
- failed/interrupted Task의 retry/replan/resume 가능 여부를 idempotency에 따라 표시한다.

### 관측과 승인

- Task detail에서 dependency, attempt, provider/model, token/cost, logs, result, error와 evidence를 보여준다.
- 외부 action마다 대상, 변경 내용, 데이터 범위와 되돌리기 방법이 있는 preview/diff를 만든다.
- `deny`, `allow once`, 정책으로 허용을 구분하고 immutable approval ledger에 기록한다.
- Run 전체 승인과 action별 승인을 별도 도메인으로 유지한다.

### Agent Studio

- 내부 역할을 재사용 가능한 Agent 정의로 승격한다.
- 이름, 아이콘, 설명, instructions, starter prompt, model/reasoning, skill, tool, file, privacy, budget을 편집한다.
- Agent를 preview/test하고 version, enable/disable, duplicate와 rollback을 지원한다.
- Main Agent가 왜 해당 Agent와 모델을 선택했는지 trace에서 설명한다.

### 산출물 경험

- 문서, spreadsheet, presentation, report와 local Site를 Artifact로 만든다.
- editor에서 직접 수정, AI revision, version 비교, download와 재사용을 제공한다.
- 최종 결과에는 완료 기준, 검증 결과, sources, 남은 위험과 usage를 포함한다.

### 완료 조건

- 한 Work가 질문→계획 수정→승인→병렬 실행→중간 steer→action 승인→Artifact 검토까지 진행된다.
- 취소·실패·interrupted 상태에서 중복 부작용 없이 안전한 다음 행동을 제시한다.
- Agent/모델/Task/Run별 usage와 선택 이유를 확인할 수 있다.
- 문서·표·presentation 중 최소 세 유형의 편집·version·download E2E가 통과한다.

## 9. 단계 5 — Web Search와 Deep Research

### 공개 Web Search

- 최신 정보가 필요한 요청을 감지하거나 사용자가 명시적으로 Search를 선택할 수 있게 한다.
- 검색 query, 방문 source, fetch 시간과 인용 범위를 provenance에 저장한다.
- 인라인 citation, Sources drawer, source preview와 broken-source 상태를 제공한다.
- domain allow/deny, recency와 local-only network block을 적용한다.

### Deep Research

- public web, 특정 site, 업로드 파일과 읽기 전용 App 중 source 범위를 선택한다.
- 제안 계획을 검토·수정한 뒤 research를 시작한다.
- 진행 activity, 발견 source, 중단과 방향 수정을 지원한다.
- 인용된 구조화 보고서와 Markdown/DOCX/PDF Artifact를 만든다.
- verifier가 citation coverage, unsupported claim과 source freshness를 검사한다.

### 완료 조건

- 최신 질문에 source-backed 응답을 제공하고 모든 핵심 claim을 근거와 연결한다.
- Deep Research가 source 선택→계획 수정→진행 개입→인용 보고서 다운로드까지 동작한다.
- local-only Project에서 network tool이 호출되지 않는다.

## 10. 단계 6 — Plugins, Apps와 멀티모달

### Plugin과 App 모델

- Plugin은 Agent/Skill/App/template을 묶는 설치 가능한 단위로 정의한다.
- Plugin Directory에서 검색, 상세, 설치, enable/disable, update와 제거를 제공한다.
- Apps 설정에서 OAuth/MCP 연결, scope, 상태, last sync와 연결 해제를 관리한다.
- 먼저 read-only search/sync만 제공하고, write action은 단계 8까지 비활성화한다.
- App disconnect와 관련 chat/memory/derived data 삭제의 차이를 설명한다.

### 권한 정책

- 기본 정책을 `Always ask`, `Any changes`, `Important actions`, `Never ask`에 대응하는 내부 등급으로 제공한다.
- App·Agent·Project별 override와 local-only/network egress guard를 둔다.
- prompt injection, data exfiltration과 unexpected scope를 감지하면 승격 승인 또는 차단한다.

### 멀티모달 lane

- 이미지 입력과 이미지 생성·편집 Library를 제공한다.
- Web 받아쓰기와 TTS를 먼저 구현하고, 이후 실시간 Voice를 추가한다.
- Voice language, voice, intelligence, transcript와 audio retention을 설정한다.
- 화면 공유·카메라는 별도 권한·retention 설계 뒤 후순위로 둔다.

### 완료 조건

- Plugin install/disable이 Agent와 tool 가용성에 즉시 반영된다.
- 읽기 전용 App source가 permission과 provenance를 지킨다.
- App을 끊은 뒤 새 접근이 차단되고 파생 데이터 처리 방법이 명확하다.
- 이미지 입력/생성과 받아쓰기/TTS의 privacy·retention 설정이 동작한다.

## 11. 단계 7 — 영속 로컬 비서, Scheduled와 예산

### 저장소와 실행

- JSON Repository를 SQLite WAL 기반 구현으로 교체한다.
- FTS로 Chat, Project, File metadata와 추출 text를 검색한다.
- durable job table, lease, heartbeat, retry class, idempotency와 dead-letter 상태를 구현한다.
- 안전한 Task만 재시작 후 재개하고 외부 부작용은 사람 확인을 요구한다.
- Windows background service/startup 운영과 graceful shutdown을 제공한다.

### Scheduled Tasks

- 전용 Scheduled 화면을 만든다.
- one-off, 반복, 시간 범위와 monitoring task를 지원한다.
- next run, last run, history, pause/resume/edit/delete를 제공한다.
- timezone, DST, missed run과 장기간 미사용 정책을 정의한다.
- browser/desktop 알림, quiet hours와 완료·실패·승인 필요 채널을 제공한다.

### 사용량과 예산

- global, Project, Thread, Run 4계층 budget을 둔다.
- 요청 전 예상 최대 비용을 예약하고 응답 뒤 실제 또는 측정 usage로 정산한다.
- 50/80/95/100% 경보와 호출 전 hard stop을 구현한다.
- Provider/모델/Agent/Project/Run/기간별 집계와 CSV/JSON export를 제공한다.
- 가격 catalog version과 measured/estimated 구분을 보존한다.

### 완료 조건

- 강제 종료 뒤 DB 일관성과 안전한 job 재개가 검증된다.
- 예약 업무가 PC 재시작, timezone과 DST 테스트를 통과한다.
- pause한 Schedule은 다시 enqueue되지 않는다.
- 예산 초과 요청이 Provider 호출 전에 차단되고 예약액이 누수되지 않는다.

## 12. 단계 8 — Sandbox, 데이터 분석, 브라우저와 외부 쓰기

### Sandbox

- `WorkspaceExecutor`를 container 또는 VM `ExecutionBackend` 뒤로 격리한다.
- read-only input snapshot과 별도 writable output을 사용한다.
- CPU, memory, time, process, disk quota와 기본 network deny를 적용한다.
- root 권한·불필요 capability를 제거하고 최소 secret만 짧게 주입한다.
- stdout/stderr 제한, redaction, artifact checksum과 malware scan hook을 둔다.

### 실행 기능

- spreadsheet/data analysis와 Python 실행을 Sandbox에서 제공한다.
- 생성 code의 build/test/preview를 격리한다.
- Browser/Computer Use는 host allowlist, login takeover와 watch mode를 포함한다.
- App write action과 외부 생성·수정·전송을 활성화한다.

### 외부 action 안전성

- action preview/diff, 대상, 계정, 데이터 범위, 위험과 rollback을 표시한다.
- approval scope와 실제 action parameter가 일치하는지 서버에서 검증한다.
- idempotency key, compensating action과 수동 복구 절차를 기록한다.
- destructive, financial, credential, public publish action에는 더 강한 정책을 적용한다.

### 완료 조건

- path traversal, symlink, network exfiltration과 resource bomb 테스트를 차단한다.
- 승인한 parameter 밖의 외부 action을 실행하지 못한다.
- Task 종료 뒤 secret과 writable layer가 폐기된다.
- 실패한 write action이 중복 적용되지 않고 복구 근거를 남긴다.

## 13. 단계 9 — 선택적 공유, 동기화와 다중 사용자

개인 PC 제품이 충분하면 이 단계는 생략한다. 공개 공유나 조직 운영 요구가 생겼을 때만 진행한다.

- 안전한 response/chat/Project snapshot link
- Artifact와 local Site의 인증된 publish
- 공동 Project와 chat/edit 권한
- 계정, secure session, MFA/passkey, OIDC/SSO
- device 간 sync와 conflict resolution
- tenant 격리, RBAC, audit export, retention, backup/restore
- TLS reverse proxy, CSRF/CSP/rate limit와 운영 monitoring
- 원격 backup과 disaster recovery drill

### PostgreSQL과 외부 Queue 전환 조건

다음 중 하나가 실제로 필요할 때만 SQLite에서 전환한다.

- 여러 App/Worker 프로세스가 동시에 쓰기
- 둘 이상의 사용자가 같은 서버 사용
- 여러 PC/서버 사이 작업 claim과 failover 필요
- SQLite lock 또는 query가 측정된 병목
- 조직 backup, replication 또는 compliance 요구

전환 시 Repository와 JobDispatcher 계약을 유지하고 one-shot migration, dry-run, row count, checksum과 rollback을 제공한다. 장기 dual-write는 피한다.

## 14. 아키텍처 전환 경계

| 관심사 | 현재 | 중간 목표 | 확장 목표 |
| --- | --- | --- | --- |
| 상태 저장 | JSON snapshot | SQLite WAL + migration | 선택적 PostgreSQL |
| 검색 | client 최근 목록 | SQLite FTS + file index | 선택적 external search |
| 작업 전달 | process-local dispatcher | SQLite durable jobs | 선택적 외부 Queue |
| 이벤트 | JSON snapshot/polling | persisted event + SSE | distributed stream |
| 비밀 | `.env.local` | Credential Manager/DPAPI | 조직 secret manager |
| 파일 | local workspace | Library + checksum + retention | object store |
| 실행 | host Codex/workspace | container/VM Sandbox | remote execution pool |
| 모델 | Provider adapter | capability catalog + eval | 조직 policy router |
| App | 없음 | MCP/OAuth read-only | 승인된 write action |

React component, Route Handler와 Agent prompt가 특정 DB, Queue, container SDK나 OAuth vendor 타입에 직접 의존하지 않게 한다.

## 15. 의도적 제외와 치환

- ChatGPT 브랜드 자산과 픽셀 단위 복제
- 소비자 Web session/cookie를 범용 API처럼 사용하는 방식
- 종료 중인 Group chats와 Pulse
- Web의 별도 Codex 모드; Ari에서는 coder specialist로 유지
- 이전 App Directory; Plugin Directory와 Apps 설정으로 대체
- Subscription/Billing 복제; Provider 비용·예산으로 치환
- Sandbox 없는 임의 code/package/browser 실행
- 인증 없는 공개 공유·LAN/인터넷 배포
- 검증되지 않은 완전 자율 외부 쓰기

## 16. 공통 출시 게이트

각 단계는 다음 질문에 모두 답할 수 있을 때 완료한다.

1. **Outcome:** 사용자가 이전 단계에서 할 수 없던 어떤 업무를 끝낼 수 있는가?
2. **Evidence:** E2E, unit, event, Artifact, citation과 usage로 완료를 어떻게 증명하는가?
3. **Integrity:** 보이는 control과 설명이 실제 capability와 일치하는가?
4. **Accessibility:** keyboard, focus, screen reader와 mobile viewport에서 사용할 수 있는가?
5. **Safety:** 실패, prompt injection, 민감 데이터와 외부 부작용에서 어디에 멈추는가?
6. **Recovery:** 새 schema, Provider, job, App 또는 executor가 실패하면 어떤 상태로 복구되는가?
7. **Cost:** route와 비용을 설명할 수 있고 예산을 호출 전에 지키는가?

## 17. 바로 이어서 구현할 순서

Phase 1은 완료됐고 Phase 2 착수 전 별도 승인만 남았다. 다음 묶음은 SSE streaming과 실제 stop, 메시지 edit/retry/branch, 응답 copy/feedback, Markdown/code/table 렌더링을 이 순서로 설계한다. Phase 1의 JSON 저장소·loopback·secret redaction·승인 경계는 그대로 유지한다.
