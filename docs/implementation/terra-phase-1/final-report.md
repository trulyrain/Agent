# Terra Phase 1 최종 보고서

## 1. Outcome

- 상태: `complete`
- 결과: Phase 1의 Project/Thread 수명주기, 검색, Settings, Temporary Chat, import/export, Work 계획 feedback, responsive/a11y와 보안 공개 경계를 구현하고 acceptance matrix를 모두 충족했다.
- 기준: tag `terra-handoff-baseline`
- 최종 작업 위치: branch `terra/phase-1`, commit message `feat: complete Terra Phase 1 acceptance gate`
- Phase 2: 시작하지 않음

## 2. 원자적 작업 묶음

| Bundle | 상태 | 핵심 결과 |
| --- | --- | --- |
| P1-00 | PASS | preflight, 기존 변경 보존, secret/baseline 검사 |
| P1-01 | PASS | store v2, migration/backup, lifecycle/Temporary 정책 |
| P1-02 | PASS | CRUD/search/settings/export/import/feedback API |
| P1-03 | PASS | 실제 Project/Thread menu, 보관함, 본문 검색 |
| P1-04 | PASS | 영속 Settings IA, redacted diagnostics |
| P1-05 | PASS | Temporary 격리, JSON/Markdown export, 2단계 import |
| P1-06 | PASS | Work revise/reject/approve/cancel 의미 분리 |
| P1-07 | PASS | keyboard/focus, 360/768/1440, axe 0 |
| P1-08 | PASS | 50 unit, 36 E2E 조합, build와 문서 동기화 |
| Feedback hardening | PASS | 독립 panel scroll, 고정 composer/header, 설정·검색 modal, project hover controls, Provider 상태 안내, 영속 pending/경과시간, Work 모델·추론 전달 |

## 3. 사용자가 새로 할 수 있는 일

- Project와 대화를 rename, pin, archive/restore, move, delete하고 과거 세션을 그대로 이어간다.
- 제목/본문을 Project·상태·모드로 검색하고 keyboard로 결과를 선택한다.
- Temporary Chat을 일반 이력·검색·내보내기와 분리해 사용하고 명시적으로 닫는다.
- theme/timezone/a11y/routing/privacy/model/reasoning/usage/data 정책을 저장한다.
- Project/Thread를 JSON/Markdown으로 내보내고 JSON을 검증·preview한 뒤 승인해 가져온다.
- Work 계획을 수정 요청, 거절 또는 승인 실행하고 실행 상태와 사용량을 확인한다. 선택한 Provider·모델·추론 강도는 planner, 하위 Agent, verifier와 synthesizer에 유지된다.
- 설정을 현재 화면 위 modal로 열고, 검색은 `Esc`와 명시적 닫기 버튼으로 종료한다.
- 응답 대기 상태와 경과시간을 저장된 assistant message에서 복원하고, 세 panel을 독립적으로 스크롤한다.

## 4. Schema migration과 rollback

- 이전/새 version: `1 → 2`
- backup: `<store>.v1-backup-<timestamp>-<uuid>.json`, exclusive create
- 새 기본값: Project `status/pinnedAt`, Thread `status/pinnedAt/temporary/expiresAt`, safe settings
- unknown/corrupt: fail closed; 원본을 덮어쓰지 않는다.
- atomic write 실패: temp 파일을 정리하고 원본 및 v1 backup을 유지한다.
- rollback: 앱을 중지하고 backup을 별도 보존한 뒤 호환 코드로 복원한다. v2를 v1로 임의 덮어쓰지 않는다.
- 실제 사용자 데이터: 테스트는 OS temp와 Playwright 격리 `ARI_DATA_DIR`만 사용했다.

## 5. 주요 API 계약

| Method/path | 목적 | 대표 검증/오류 |
| --- | --- | --- |
| `PATCH/DELETE /api/projects/:id` | rename/pin/archive/delete | Zod 400, missing 404, last-active/active Work 409 |
| `PATCH/DELETE /api/threads/:id` | rename/pin/archive/move/delete | Zod 400, missing 404, active Work 409 |
| `GET /api/search` | title/body/filter search | query/status/mode/limit 검증, Temporary 제외 |
| `GET/PATCH /api/settings` | safe public settings | enum/length/timezone 검증, secret 비노출 |
| `GET /api/data/export` | versioned JSON/Markdown | scope 검증, Temporary 400 |
| `POST /api/data/import/preview` | parse/dry-run/remap preview | invalid/no-write |
| `POST /api/data/import/commit` | 명시 승인 atomic import | token 검증, 모든 ID remap |
| `POST /api/runs/:id/plan-feedback` | revise/reject | 상태 409, feedback 제한, 자동 실행 없음 |

## 6. Dead control 결과

- 시작: 28개 기준선 항목 중 dead/partial/misleading/responsive defect 포함
- 종료: working 22, disabled-with-reason 3, removed/reworded 3
- 남은 dead control: 0
- 상세: `dead-control-register.md`

## 7. 검증 결과

| 명령/검사 | 결과 | 근거 |
| --- | --- | --- |
| `npm run check:secrets` | PASS | non-fixture credential candidate 0 |
| `npm run typecheck` | PASS | TypeScript 오류 0 |
| `npm run lint` | PASS | ESLint 오류/경고 0 |
| `npm test` | PASS | 6 files, 50 tests |
| `npm run build` | PASS | Next.js production build |
| `npm run test:e2e` | PASS | 42 조합: 24 passed, 18 intentional cross-viewport skips |
| axe | PASS | 360/768/1440 critical/serious 0 |
| browser payload scan | PASS | raw secret/private environment name 0 |
| in-app browser QA | PASS | composer viewport 고정, 문서 scroll 없음, settings/search modal URL 유지, console error 0 |

## 8. 접근성·반응형

- Ctrl/Cmd+K, Ctrl/Cmd+N, menu/listbox arrow key, Enter와 Escape를 연결했다.
- modal focus trap/restore와 menu 첫 항목 focus/trigger restore를 검증했다.
- 360px와 768px에서 sidebar/inspector를 상호 배타로 열고 backdrop 또는 명시 닫기를 제공한다.
- scrollable conversation 영역은 keyboard focus가 가능하다.
- 공통 보조색 대비를 조정해 axe serious `color-contrast` 위반을 0으로 만들었다.

## 9. 보안·개인정보

- bootstrap/HTML/DOM에는 credential value와 private environment variable name이 없다.
- Provider detail은 서버 공개 경계에서 credential과 내부 설정 이름을 일반화한다.
- local-only, official-origin pinning, HTTPS/loopback HTTP, redirect 거부와 child-process env allowlist 테스트를 유지했다.
- Temporary content는 일반 history/search/export/context에서 제외하고 삭제 뒤 Usage 식별자를 익명화한다.
- 실제 Provider 진단이나 사용자 운영 데이터에는 접근하지 않았다. E2E는 Demo mode만 사용했다.

## 10. Import·삭제·복구

- invalid import와 preview는 write 0회다.
- commit은 Project/Thread/Run/Task/Event reference를 새 ID로 remap해 atomic write한다.
- delete cascade 뒤 dangling reference가 없고 aggregate usage 합계는 유지된다.
- 재시작 시 active Work는 자동 재실행하지 않고 interrupted/cancelled 의미를 보존한다.

## 11. 변경 편차와 남은 위험

- Windows atomic JSON replace와 백신 지연을 반영해 unit/E2E timeout을 현실적으로 조정했다. 검증 assertion은 완화하지 않았다.
- Next dev 생성물과 production build의 동일 `.next` 재사용으로 동적 API route가 일시 404가 되는 Windows 회귀를 확인했다. E2E는 매 실행 새 production build/server를 사용해 배포 경로를 결정론적으로 검증한다.
- 전체 app에 글자 배율을 적용하므로 모바일의 가장 큰 글자에서는 sidebar가 화면 대부분을 차지할 수 있다. 내부 닫기 control은 유지된다.
- JSON은 단일 프로세스 MVP 경계이며 DB, PTY, GitLab, durable queue, sandbox는 이번 Phase에 포함하지 않았다.
- streaming/stop/edit/retry/branch, files/Library/Memory와 action-level approval는 다음 Phase 대상이다. 서버 workspace 산출물, 우측 탭 미리보기와 다운로드도 Phase 1의 금지된 파일 계층이므로 이번 구현에는 포함하지 않았다.

## 12. Agent별·Model별 사용량

현재 실행 환경은 Agent별·Model별 입력/출력 token telemetry를 제공하지 않는다. 따라서 수치를 추정하지 않는다.

| Agent/역할 | Model | 입력 token | 출력 token | 근거 |
| --- | --- | ---: | ---: | --- |
| Codex primary implementation agent | 실행 환경 비공개 | 측정 불가 | 측정 불가 | 세부 telemetry 미제공 |

향후 Ari 자체 호출은 Usage 원장에 provider/model/agentRole과 input/output token을 기록한다. Codex 작업 세션의 사용량은 호스트가 telemetry API를 제공해야 정확히 집계할 수 있다.

## 13. 다음 단계

Phase 2 착수 전 사용자가 Phase 1을 직접 확인하고 별도 승인을 제공한다. 다음 후보는 SSE streaming, 실제 stop, edit/retry/branch와 응답 action이다.

**Phase 2는 자동 시작하지 않았습니다.**
