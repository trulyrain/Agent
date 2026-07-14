# Terra Phase 1 구현 인수인계

기준일: **2026-07-14 (Asia/Seoul)**  
대상 모델: **GPT-5.6 Terra / high reasoning**  
제품 기준선: `docs/chatgpt-parity-audit.md`에 고정된 ChatGPT Web Chat/Work 개념

## 1. 인수인계 상태

이 디렉터리는 Terra가 추가 기획 없이 구현을 시작하기 위한 실행 계약이다. 저장소 루트의 `.codex/config.toml`은 새 Codex 작업에서 Terra와 high reasoning을 프로젝트 기본값으로 요청한다. 이미 열린 작업에서 사용자가 선택한 모델은 이 기본값을 덮어쓸 수 있다.

Terra는 먼저 `AGENTS.md`와 이 패킷을 모두 읽고 P1-00 preflight 결과를 남긴 뒤 구현한다. 범위나 보안 경계를 바꾸는 판단이 필요하지 않은 한 사용자에게 계획을 다시 작성해 달라고 요청하지 않는다.

권장 시작 지시문은 다음과 같다.

> 루트 AGENTS.md와 docs/implementation/terra-phase-1/ 전체를 읽고, work-breakdown의 의존 순서대로 Phase 1만 구현해줘. P1-00 기준선을 먼저 확인하고 원자적 작업 묶음마다 검증해. acceptance-matrix를 모두 충족하지 못하면 완료라고 하지 말고 final-report-template 형식으로 정확히 보고해. Phase 2는 시작하지 마.

## 2. 목표 결과

Phase 1이 끝나면 사용자는 다음을 실제로 수행할 수 있어야 한다.

- Project와 Thread 생성, 이름 변경, pin, archive/restore, Project 이동과 안전한 삭제
- 제목과 메시지 본문 전역 검색, Project/상태/모드 필터, 보관함 사용
- 동작하는 Settings 허브에서 테마, 언어, 시간대, 접근성, routing/privacy와 비용 경고 기준 설정
- 비밀값 없이 Provider 진단 상태, Storage, Security 상태 확인
- Temporary Chat 생성과 명시적 종료/만료, 일반 기록·검색·export에서 제외
- Project/Thread JSON·Markdown export와 검증·preview·승인을 거친 import
- Work 계획 승인, 실제 계획 수정 요청, 거절, 실행 취소를 서로 다른 의미로 수행
- keyboard-only와 360px/768px/desktop에서 위 흐름 사용
- 화면에 보이는 모든 control이 동작하거나 이유와 목표 Phase가 표시된 disabled 상태

## 3. 범위 밖

다음은 설계 여지를 남기되 Phase 1에서 구현하지 않는다.

- 토큰 SSE streaming, 사용자 메시지 edit, 응답 retry/branch/share
- Project knowledge, Memory engine, 실제 file upload/Library/Artifact editor
- Web Search, Deep Research, citation/source panel
- Plugins, Apps, OAuth/MCP connector, Voice, Images
- durable scheduler/job, SQLite/PostgreSQL, 외부 queue/worker
- container/VM sandbox, 임의 code/package/browser 실행, 외부 write action
- 인증 없는 LAN/인터넷 공개, 다중 사용자·공유·결제 기능

범위 밖 control이 UI에 필요하면 disabled 상태로 이유와 로드맵 Phase를 표시한다. 동작하는 것처럼 보이는 placeholder는 허용하지 않는다.

## 4. 고정된 제품·데이터 결정

구현 중 다시 결정하지 않도록 다음 정책을 고정한다.

### Schema와 migration

- `AriStoreData.version`을 2로 올리고 v1→v2의 명시적 migration을 제공한다.
- migration은 원본을 먼저 검증하고, 같은 디렉터리에 timestamped backup을 만든 뒤 atomic replace한다.
- unknown version/손상 JSON은 원본을 덮어쓰지 않고 진단 가능한 오류로 중단한다.
- v2에는 Project 상태/pin, Thread pin/temporary/expiry, 영속 `AriSettings`를 포함한다.
- 새 필드에는 결정론적 기본값과 round-trip/restart 테스트가 필요하다.

### 이동·보관·삭제

- archive는 비파괴적이며 검색/보관함 필터로 복원할 수 있다.
- 비종료 Work Run이 연결된 Thread의 이동과 hard delete는 `409 Conflict`로 거절한다.
- Thread 이동은 Thread와 연결된 모든 Run의 `projectId`를 하나의 store mutation에서 갱신한다.
- hard delete는 Message, Run, Task, Event를 cascade한다.
- Usage ledger의 token/cost 합계는 감사·비용 정확성을 위해 유지하되 삭제된 Thread/Run/Task ID를 제거해 익명화한다. dangling reference는 0이어야 한다.
- 마지막 active Project 삭제는 `409`로 거절한다.

### Temporary Chat

- 활성 중에는 로컬 JSON에 저장할 수 있지만 `temporary=true`로 분리한다.
- 일반 sidebar/history, 전역 검색, Project export/import 대상에서 제외한다.
- 명시적 종료 또는 기본 24시간 만료 시 Thread/Message/Run/Task/Event를 삭제하고 Usage 식별자는 위 정책대로 익명화한다.
- 시작 시 만료된 Temporary Chat을 purge하고 자동 Memory/Project context에는 절대 사용하지 않는다.
- UI는 로컬 content 삭제 시점과 익명 aggregate usage 보존 사실을 명확히 설명한다.

### Settings와 비밀

- 영속 활성 항목: `theme`, `language`, IANA `timezone`, `reducedMotion`, `highContrast`, 글자 크기, routing profile, `localOnly`, 월 비용 **경고 기준**.
- 지원 언어로 표시한 항목은 shell, dialog, Settings의 사용자 노출 문구에 실제 반영한다. 미지원 언어는 선택지로 노출하지 않는다.
- 비용 값은 Phase 1에서 경고 기준일 뿐 hard stop이 아니다. 한도 차단처럼 표현하지 않는다.
- Provider credential은 환경/향후 SecretProvider에만 존재한다. store/bootstrap/HTML/client state에는 raw key, URL credential 또는 환경 변수 값이 없어야 한다.

### Work 계획 feedback

- `approve`, `revise`, `reject`, `cancel`은 별도 action이다.
- `revise`는 `awaiting_approval`에서 feedback을 받아 실제 plan과 pending task graph를 새 revision으로 교체하고 감사 이벤트를 남긴 뒤 다시 승인을 기다린다.
- `reject`는 feedback 필수이며 terminal `cancelled`가 된다. `cancel`은 계획 거절과 다른 사용자 중단 action이다.
- feedback만 저장하고 기존 계획을 그대로 실행하는 구현은 불합격이다.

## 5. 실행 순서와 병렬화

의존 그래프는 다음과 같다.

```text
P1-00 → P1-01 → P1-02 ─┬→ P1-03 ─┐
                        ├→ P1-04 ─┼→ P1-07 → P1-08
                        └→ P1-06 ─┤
                 P1-04 ─→ P1-05 ─┘
```

P1-03, P1-04, P1-06은 API 기반이 고정된 뒤 병렬화할 수 있다. 단, `AriApp.tsx`, 공용 dialog/menu, CSS는 한 명의 UI integration owner만 최종 편집한다. 하위 Agent가 같은 파일을 동시에 수정하지 않는다.

## 6. 기준선과 Git 계약

- Terra 시작 기준점은 로컬 Git tag `terra-handoff-baseline`이다.
- 구현 브랜치는 `terra/phase-1`이다.
- 시작할 때 `git status --short --branch`와 `git rev-parse terra-handoff-baseline`을 확인한다.
- 기준선 검증 결과는 `readiness-checklist.md`를 확인하되 Terra가 자신의 환경에서 다시 실행한다.
- 실제 사용자 Provider 진단과 실데이터 migration은 preflight에서 실행하지 않는다.

## 7. 외부 선행 조건

다음은 코드만으로 완료할 수 없으며 Terra가 완료했다고 표시해서는 안 된다.

- 과거 대화에 노출된 credential의 서버측 폐기와 새 credential 발급
- 새 credential을 OS 보안 저장소에 등록
- 사내 endpoint의 실제 모델 ID와 chat/streaming/tool/structured-output capability 승인된 환경에서 검증
- 실제 사용자 데이터가 생긴 뒤 migration 전 별도 backup 정책 승인

이 선행 조건은 Phase 1 UI/데이터 구현을 막지는 않지만, Phase 0 또는 production readiness를 완료로 만들지는 않는다.

## 8. 완료 정의

다음이 모두 참이어야 한다.

1. `acceptance-matrix.md`가 증거와 함께 전부 PASS다.
2. dead-control register의 모든 항목이 `working` 또는 `disabled-with-reason`이다.
3. `npm run check`, `npm run test:e2e`와 axe 검사가 통과한다.
4. 테스트는 Demo 모드와 격리된 temp `ARI_DATA_DIR`만 사용한다.
5. 비밀 패턴 scan과 bootstrap/browser payload 검사가 0건이다.
6. 문서의 구현 상태가 코드와 일치한다.
7. `final-report-template.md` 형식으로 결과를 보고한다.
8. Phase 2를 자동으로 시작하지 않는다.
