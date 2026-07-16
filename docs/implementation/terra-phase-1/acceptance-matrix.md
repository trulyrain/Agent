# Phase 1 완료 검증표

Terra는 `NOT RUN`을 실제 결과와 증거로 바꾼다. 일부 PASS와 설명만으로 전체 Phase를 완료 처리하지 않는다. 증거 경로는 저장소 상대 경로 또는 CI/terminal 결과 식별자를 사용하고 비밀값을 포함하지 않는다.

| ID | 요구사항 | 필수 자동 검증 | 추가 증거 | 최종 결과 |
| --- | --- | --- | --- | --- |
| PRE-01 | baseline tag/branch/status 확인, 기존 변경 보존 | Git preflight | 시작 commit/hash | PASS — `terra/phase-1`, `terra-handoff-baseline`, 기존 dirty inventory 보존 |
| PRE-02 | 기존 type/lint/unit/build 기준선 확인 | 4개 baseline 명령 | test count와 기존 실패 구분 | PASS — 캐시/개발 서버 점유 문제를 소스 회귀와 분리, 최종 gate 통과 |
| SEC-01 | tracked source/docs/bundle에 credential 없음 | secret pattern scan | 값 없는 경로 요약 | PASS — `npm run check:secrets` 0건 |
| MIG-01 | v1 fixture가 v2로 정확히 migration | store unit test | migration 전후 field 표 | PASS — `store.test.ts` v1→v2 fixture |
| MIG-02 | v2 save/restart/round-trip 안정 | store integration test | temp data 경로 | PASS — OS temp 격리 store restart test |
| MIG-03 | unknown/corrupt schema fail closed, 원본 불변 | store failure test | checksum/backup 증거 | PASS — corrupt/unknown/write-failure tests |
| DATA-01 | Thread move가 Thread와 모든 Run을 atomic하게 이동 | store/API test | mutation 결과 | PASS — atomic move unit + lifecycle E2E |
| DATA-02 | active Work가 있는 Thread move/delete는 409 | store/API test | UI 오류 흐름 | PASS — conflict unit 및 `apiError` 409 mapping |
| DATA-03 | delete cascade 뒤 Message/Run/Task/Event 고아 0 | store unit test | 삭제 impact preview | PASS — cascade unit, UI confirm 설명 |
| DATA-04 | Usage 합계 유지, 삭제 대상 식별자 익명화, dangling reference 0 | store unit test | 삭제 전후 합계 | PASS — anonymized usage unit |
| DATA-05 | 마지막 active Project 삭제 보호 | store/API test | 409 UI | PASS — last-active protection unit 및 UI 오류 처리 |
| API-01 | Project/Thread rename, pin, archive/restore, move, delete 계약 | API tests | schema/status 표 | PASS — route handlers + desktop lifecycle E2E |
| API-02 | 모든 mutation 입력 Zod 검증과 400/404/409 일관성 | API tests | 대표 payload/error | PASS — E2E 400/404 + conflict unit |
| SEARCH-01 | 제목과 본문 검색, Project/status/mode filter, 결정론적 정렬 | unit/API/E2E | snippet 예시 | PASS — body hit/filter/keyboard E2E |
| SEARCH-02 | Temporary content가 일반 검색 결과에서 0 | API/E2E | negative assertion | PASS — Temporary negative E2E |
| UI-01 | create/rename/pin/archive/restore/move/delete 전체 흐름 | Playwright E2E | desktop screenshot/trace | PASS — `phase1.spec.ts` lifecycle scenarios |
| UI-02 | 보이는 dead control 0 | interaction test/E2E | closed register | PASS — register 28/28 closed |
| UI-03 | Demo/provider/privacy/approval 문구가 실제 상태와 일치 | state matrix test | 상태별 screenshot | PASS — bootstrap-derived UI + E2E |
| SET-01 | Settings 활성 값이 reload와 server restart 뒤 유지 | store/API/E2E | restart evidence | PASS — reload E2E + store process-restart test |
| SET-02 | theme/language/timezone/a11y 설정이 실제 UI에 반영 | component/E2E | DOM/CSS assertion | PASS — HTML dataset/lang and reload assertions |
| SET-03 | 미구현 설정은 이유+목표 Phase가 있는 disabled 상태 | component/E2E | 탭 inventory | PASS — Settings IA inventory |
| SEC-02 | bootstrap/HTML/DOM/client state에 raw secret/private env 값 없음 | API/E2E payload scan | redacted result count 0 | PASS — dedicated bootstrap/DOM E2E 0건 |
| SEC-03 | local-only/origin/redirect/TLS/redaction 회귀 없음 | existing+new security tests | invariant checklist | PASS — `security.test.ts`, provider redaction tests |
| TMP-01 | Temporary가 일반 history/search/export/context에서 제외 | store/API/E2E | negative assertions | PASS — search/export negative E2E |
| TMP-02 | close/24h expiry/startup purge와 Usage 익명화 동작 | fake-clock integration test | policy UI | PASS — startup purge/usage unit + close E2E |
| EXP-01 | Project/Thread JSON·Markdown export가 scope와 version을 지킴 | unit/API/E2E | sample manifest | PASS — `ari-export/v1`, scoped data-transfer tests/UI actions |
| IMP-01 | invalid import와 dry-run은 write 0회 | store/API test | before/after checksum | PASS — invalid/no-write unit |
| IMP-02 | ID conflict remap, preview 승인, atomic commit/rollback | store/API/E2E | remap summary | PASS — remap unit + preview/approval E2E |
| WORK-01 | revise가 plan/task/revision/events를 실제 변경하고 승인 대기 | orchestrator/API/E2E | event timeline | PASS — orchestrator unit + revise E2E |
| WORK-02 | approve/revise/reject/cancel 의미와 상태가 분리 | state transition tests | UI action matrix | PASS — approve/revise/reject E2E + cancel units |
| WORK-03 | 재계획 실패 시 기존 plan 보존, 자동 실행 없음 | failure test | recovery evidence | PASS — orchestrator failure unit |
| A11Y-01 | dialog/menu/search keyboard와 focus trap/restore/Esc | Playwright keyboard E2E | focus assertions | PASS — menu/dialog focus and Escape E2E |
| A11Y-02 | critical/serious axe violation 0 | axe Playwright test | report | PASS — 3 viewport critical/serious 0 |
| RESP-01 | 360px viewport 핵심 흐름, panel overlap 없음 | Playwright project | screenshot | PASS — `mobile-chromium` |
| RESP-02 | 768px viewport 핵심 흐름, panel overlap 없음 | Playwright project | screenshot | PASS — `tablet-chromium` |
| RESP-03 | desktop viewport 핵심 흐름 | Playwright project | screenshot | PASS — `desktop-chromium` |
| REG-01 | typecheck, lint, unit/API/component, production build PASS | `npm run check` | test count/duration | PASS — 50 unit, production build |
| REG-02 | 전체 E2E PASS, 격리 data와 Demo mode 사용 | `npm run test:e2e` | project별 count | PASS — 24 passed, 18 intentional viewport skips |
| DOC-01 | README/parity/roadmap/register가 실제 구현 상태와 일치 | doc review | 변경 목록 | PASS — 2026-07-16 문서 동기화 |
| REP-01 | Agent별·Model별 측정 사용량만 보고 | final report review | telemetry source 또는 측정 불가 | PASS — telemetry 미제공을 측정 불가로 명시 |

## 필수 E2E 시나리오

1. Project 생성 → rename → pin → archive → restore → 안전한 delete.
2. Chat 생성 → rename → pin → 다른 Project 이동 → archive → 보관함 복원 → delete.
3. 메시지 본문 검색 → Project/status/mode 필터 → keyboard로 결과 선택.
4. Settings 변경 → reload → server restart → 값 및 실제 화면 반영 확인.
5. bootstrap/HTML/DOM에서 credential-shaped key/value가 없음을 확인.
6. Temporary Chat 생성 → 일반 목록/search/export 제외 → close; fake clock 만료와 startup purge.
7. JSON export → import dry-run → remap preview → 승인 commit; invalid import의 무변경 확인.
8. Work 계획 생성 → 수정 요청 → 새 plan 확인 → 승인 실행; 별도 Run에서 reject와 cancel 확인.
9. 360px, 768px, desktop에서 create/search/settings/delete 흐름과 panel 상호 배타 확인.
10. keyboard-only로 command shortcut, dialog/menu navigation, focus restore 확인.

## 결과 판정

- **PASS:** 요구사항과 자동 검증이 모두 충족되고 증거가 있다.
- **FAIL:** 동작 또는 검증이 요구와 다르다.
- **BLOCKED:** 외부 권한/환경 때문에 실행할 수 없으며 안전한 대안도 없다.
- **NOT RUN:** 아직 검증하지 않았다.

FAIL, BLOCKED, NOT RUN이 하나라도 있으면 최종 결과는 `partial` 또는 `blocked`이며 `complete`가 아니다.
