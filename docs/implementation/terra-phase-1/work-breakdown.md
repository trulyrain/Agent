# Phase 1 원자적 작업 분해

각 묶음은 독립적으로 검토 가능한 commit/checkpoint가 되어야 한다. 구현 중 더 작은 묶음으로 나눌 수 있지만 순서와 완료 기준을 합치거나 건너뛰지 않는다.

## P1-00 — Preflight와 기준선

의존성: 없음

작업:

- `AGENTS.md`와 인수인계 패킷을 전부 읽는다.
- Git branch/tag/status와 실제 수정 파일 inventory를 기록한다.
- `dead-control-register.md`를 현재 DOM과 keyboard 동작 기준으로 보완한다.
- `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`를 실행한다.
- 값은 출력하지 않는 secret scan을 소스, 문서, tracked 환경 파일, 생성 bundle에 수행한다.
- `.env.local`과 실제 사용자 runtime 데이터는 읽거나 수정하지 않는다.

완료 증거:

- 기준선 명령별 exit code와 test count
- 기존 실패와 새 실패의 구분
- 변경 전 dead-control 수
- baseline tag와 현재 branch

중단:

- raw secret, unknown/corrupt 실데이터, 기존 변경 충돌, 보안 불변조건 위반을 발견하면 값을 출력하지 말고 보고한다.

## P1-01 — Domain, store v2와 migration

의존성: P1-00

예상 영역: `src/core/types.ts`, `src/server/store.ts`, store tests

작업:

- Project에 `status`, `pinnedAt`; Thread에 `pinnedAt`, `temporary`, `expiresAt`를 추가한다.
- Thread update/move에 `projectId`를 허용한다.
- `AriSettings`와 browser에 노출 가능한 safe public settings 계약을 정의한다.
- `AriStoreData.version = 2`와 v1→v2 migration/backup/atomic replace를 구현한다.
- 이동·보관·삭제·Temporary purge 정책을 README의 고정 결정대로 store mutation에 구현한다.
- Store 오류를 400/404/409/500으로 안정적으로 매핑할 수 있는 typed error를 둔다.

필수 테스트:

- v1 fixture migration, v2 round-trip, 재시작 안정성
- unknown version과 corrupt JSON이 원본 무변경으로 실패
- backup 생성과 write 실패 시 원본 유지
- active Work 이동/삭제 conflict
- move의 Thread/Run project 일치
- cascade와 Usage 익명화 후 dangling reference 0, aggregate usage 불변
- 마지막 active Project 보호
- Temporary close/expiry/startup purge

## P1-02 — REST API와 공개 bootstrap 계약

의존성: P1-01

예상 영역: dynamic Project/Thread routes, search/settings/data routes, bootstrap, HTTP tests

추가 API:

- `PATCH|DELETE /api/projects/:projectId`
- `PATCH|DELETE /api/threads/:threadId`
- `GET /api/search?q=&projectId=&status=&mode=&limit=`
- `GET|PATCH /api/settings`
- Project/Thread export endpoints
- import validate/preview/commit endpoints 또는 동일 의미의 명시적 2단계 계약
- Temporary create/close/purge에 필요한 endpoint
- `POST /api/runs/:runId/plan-feedback`

규칙:

- 모든 입력은 Zod로 검증하고 길이·enum·ID·timezone을 제한한다.
- `ariRuntime.initialize()`, `apiError()`, `cache-control: no-store` 패턴을 유지한다.
- rename/pin/archive/unarchive/delete/move가 명시적인 request/response schema를 가진다.
- search는 JSON server scan을 사용하고 제목+message body, Project/상태/모드 필터, 안전한 snippet, 결정론적 정렬을 제공한다.
- 일반 search 결과에 Temporary content가 없어야 한다.
- bootstrap에는 safe public settings와 credential `configured` 상태만 포함한다.
- import는 parse/version/ID/reference 검증 → dry-run preview → 사용자 승인 token/commit의 2단계다. invalid import는 write 0회다.
- ID 충돌은 새 ID 발급과 모든 reference remap으로 처리한다. 원본 ID 덮어쓰기는 금지한다.

필수 테스트:

- 성공 계약, Zod 400, missing 404, conflict 409
- search body hit/filter/sort/snippet/temp exclusion
- Settings patch와 secret-shaped key/value가 응답에 없는지 검사
- import invalid/no-write, dry-run, remap, atomic commit, rollback

## P1-03 — Shell, CRUD, 검색과 보관함 UI

의존성: P1-02

예상 영역: `AriApp.tsx`, shell/menu/dialog/search components, CSS

작업:

- Project picker와 Project/Thread `…`를 실제 menu로 만든다.
- rename, pin, archive/restore, move, delete preview/confirm을 연결한다.
- Pinned/Recents/Archived의 결정론적 정렬과 빈 상태를 제공한다.
- 전역 search dialog에 debounce, 필터, keyboard navigation, snippet과 결과 이동을 구현한다.
- Activity는 실제 최근 Run/Event view에 연결하거나 `Phase 4 준비 중`인 disabled control로 바꾼다.
- attachment와 File은 `Phase 3` 사유가 있는 disabled control로 바꾸고 starter의 가짜 첨부 문구를 제거한다.
- Chat 전송 중 실제 취소가 없다면 stop처럼 보이는 control을 spinner/non-control로 바꾼다.
- privacy/provider/approval 문구는 bootstrap의 실제 상태에서 파생한다.

완료 증거:

- CRUD와 search E2E
- 위험한 삭제의 영향 preview와 409 UI
- dead-control register 관련 항목 closed

## P1-04 — Settings 허브

의존성: P1-01, P1-02. P1-03과 병렬 가능하나 공용 UI owner를 정한다.

예상 영역: `/settings`, settings components, navigation, CSS

전체 탭 IA:

- General & Accessibility
- Providers & Models
- Routing & Privacy
- Agents & Tools
- Personalization & Memory
- Apps & Plugins
- Notifications
- Usage & Budgets
- Data Controls
- Storage
- Security
- Advanced & About

Phase 1 활성 항목:

- theme, 지원 language, IANA timezone
- reduced motion, high contrast, font size
- Provider 진단 실행과 read-only configured/health/model 상태
- `Auto | Local-first | Fast | Deep` routing profile, `localOnly`
- 월 비용 경고 기준(Phase 7 hard stop과 명확히 구분)
- export/import와 Temporary 정책 진입점
- data/workspace 위치의 redacted/read-only diagnostics
- loopback, Demo, secret-store 준비 상태와 앱/version 정보

나머지는 disabled 상태로 이유와 목표 Phase를 표시한다. 저장 성공 toast만 보이고 재시작 후 값이 사라지는 구현은 불합격이다.

필수 테스트:

- 활성 설정의 save/reload/process restart persistence
- theme/language/timezone/a11y가 실제 UI에 반영
- keyboard tabs와 focus
- DOM, HTML, bootstrap, client state에서 secret 값과 private env key 0건

## P1-05 — Data Controls, Temporary Chat와 export/import

의존성: P1-01, P1-02, P1-04

작업:

- Temporary Chat 생성, 명확한 badge/policy, close, expiry purge를 연결한다.
- 일반 history/search/export/Project context에서 Temporary content를 제외한다.
- Project/Thread를 versioned JSON과 읽기 쉬운 Markdown으로 export한다.
- import file을 validate하고 변경 수·충돌·새 ID remap·위험을 preview한 뒤 명시 승인으로 atomic commit한다.
- archive/delete all, backup/restore, retention이 이번 단계에 완전 구현되지 않으면 위험 설명과 목표 Phase가 있는 disabled control로 둔다.
- 사용자에게 content 삭제와 익명 aggregate usage 보존 정책을 표시한다.

필수 테스트:

- temp exclusion/close/expiry/restart purge
- export가 scope를 지키고 secret/private setting을 제외
- import dry-run/invalid/no-write/remap/commit/rollback
- dialog keyboard/focus와 destructive confirmation

## P1-06 — Work 계획 수정·거절·취소

의존성: P1-01, P1-02

예상 영역: orchestrator/store, plan feedback route, run UI, tests

작업:

- `plan-feedback` 입력을 `revise | reject`와 제한된 feedback text로 검증한다.
- revise는 `awaiting_approval`에서만 허용한다.
- 기존 objective/plan/feedback으로 재계획하고 `revision`을 증가시킨다.
- superseded pending task를 audit 가능한 `cancelled` 또는 `skipped`로 남기고 새 task graph를 만든다.
- `run.plan_revision_requested`, `run.plan_revised` event에 비밀 없는 요약과 revision을 기록한다.
- 재계획 뒤 계속 `awaiting_approval`이며 자동 실행하지 않는다.
- reject는 feedback 필수, terminal cancelled와 별도 event를 남긴다.
- 기존 approve endpoint 호환을 유지하고 실행 cancel과 reject를 혼동하지 않는다.
- UI에 수정 요청 textarea/dialog, 거절 confirm, 승인, 실행 취소를 각각 제공한다.

필수 테스트:

- 잘못된 상태 409
- revise가 실제 plan/task/event/revision을 변경하고 재승인 대기
- reject/cancel/approve 상태와 event 분리
- 모델 실패 시 원 plan 보존과 오류 표시

## P1-07 — Responsive, 접근성, keyboard

의존성: P1-03, P1-04, P1-05, P1-06

작업:

- `Ctrl/Cmd+K`, `Ctrl/Cmd+N`, `Esc`, panel toggle의 안내와 실제 동작을 일치시킨다.
- dialog에 `role=dialog`, `aria-modal`, accessible name, focus trap/restore, Escape와 backdrop 의미를 구현한다.
- menu/listbox/search results를 arrow/Enter/Escape로 사용할 수 있게 한다.
- 850px 이하 첫 진입에서 sidebar와 inspector를 상호 배타로 만들고 backdrop/scroll lock을 적용한다.
- 360px, 768px, desktop에서 composer, modal, Settings, delete preview와 Work actions가 잘리지 않게 한다.
- reduced motion/high contrast/font size 설정을 CSS에 반영한다.

완료 증거:

- keyboard-only 주요 흐름
- dialog close 뒤 focus restore
- axe critical/serious 0
- 세 viewport의 screenshot/visual 결과

## P1-08 — 회귀 테스트, 문서와 출시 게이트

의존성: P1-01~P1-07 전체

작업:

- unit/API/component/E2E를 누락 없이 보강한다.
- Playwright는 격리 `ARI_DATA_DIR`, Demo mode, loopback server를 사용한다.
- CRUD, search, archive, Settings restart, secret absence, Temporary, import, Work feedback, viewport와 keyboard 흐름을 E2E로 고정한다.
- `dead-control-register.md`, parity audit, roadmap, README의 구현 상태를 실제 코드에 맞춘다.
- `acceptance-matrix.md`에 명령, 결과, test count, viewport와 증거 파일을 기록한다.
- `final-report-template.md`로 최종 보고한다.

최종 명령:

```powershell
npm run check
npm run test:e2e
```

browser binary 또는 플랫폼 권한 때문에 E2E를 실행하지 못하면 정확히 `미검증`으로 보고하고 Phase 1 완료를 선언하지 않는다.

## 공통 stop/escalation 조건

- raw secret 발견 또는 credential 회전 필요
- 사용자 실데이터의 backup 불가, unknown version, corrupt JSON
- 기존 dirty change와 구현 범위가 충돌
- local-only/origin/TLS/redirect/redaction/env allowlist 약화가 필요
- LAN 공개, credential 입력 UI, DB/SSE/files/connectors 등 범위 확장 필요
- 검토되지 않은 native/install script 의존성 또는 외부 시스템 write 필요
- active Run의 외부 부작용 완료 여부를 추측해야 함

중단 시 이미 안전하게 완료한 검증과 정확한 blocker를 보고한다. 작업이 어렵거나 오래 걸린다는 이유만으로 완료 조건을 낮추지 않는다.
