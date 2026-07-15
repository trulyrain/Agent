# Dead control 기준선 register

이 표는 2026-07-14의 `AriApp.tsx`를 기준으로 한 **시작 inventory**다. 표 안의 `dead`, `partial`, `misleading`은 당시 기준선이며 현재 상태가 아니다. 2026-07-15 종료 검증에서 28개 항목을 모두 아래처럼 닫았다.

| 종료 상태 | ID | 증거 |
| --- | --- | --- |
| working | DC-001~003, DC-005~013, DC-015~016, DC-019, DC-021~026 | `tests/e2e/phase1.spec.ts`의 lifecycle/search/menu/dialog/focus/Work 테스트 |
| disabled-with-reason | DC-004, DC-017~018 | native disabled와 목표 Phase 설명 |
| removed/reworded | DC-014, DC-020, DC-028 | 가짜 첨부 전제 제거, pending stop을 spinner로 변경, 외부 쓰기 비활성 문구로 교체 |
| responsive working | DC-027 | 360/768/1440 Playwright panel 상호 배타 및 axe 검사 |

종료 합계는 `working 22`, `disabled-with-reason 3`, `removed/reworded 3`이며 현재 노출된 `dead/partial/misleading` control은 0개다.

| ID | 현재 노출 surface | 기준선 상태 | 문제/오해 가능성 | Phase 1 목표 |
| --- | --- | --- | --- | --- |
| DC-001 | Sidebar 닫기/열기 | working | accessible name 보강 완료, focus 회귀 확인 필요 | working + focus |
| DC-002 | `새 작업` | working-partial | `Ctrl N` 안내가 실제 shortcut과 연결되지 않음 | working + Ctrl/Cmd+N |
| DC-003 | `검색` | partial | dialog input이 query를 사용하지 않고 최근 Thread만 표시 | 실제 전역 검색 + Ctrl/Cmd+K |
| DC-004 | `활동` | dead | click handler 없음 | 실제 최근 Run/Event 또는 Phase 4 disabled-with-reason |
| DC-005 | `보관함` | dead | click handler 없음 | 실제 Project/Thread archive/restore view |
| DC-006 | Project 추가 `+` | working-partial | modal semantics/focus restore/Esc 없음 | accessible working dialog |
| DC-007 | Project row의 `…` glyph | misleading | row 선택만 수행, menu처럼 보임 | 별도 accessible CRUD menu |
| DC-008 | 최근 Thread row | working | keyboard/menu lifecycle 기능 없음 | 선택 + 별도 CRUD menu |
| DC-009 | Account/Settings row | dead surface | Settings icon이 있지만 interactive하지 않음 | 실제 Settings route/button |
| DC-010 | 상단 Project picker | dead | button이지만 handler 없음 | Project 선택 menu |
| DC-011 | Chat/Work switch | working | 새 Thread/현재 Thread 의미가 불명확할 수 있음 | 상태 의미와 label 명확화 |
| DC-012 | `로컬 우선` privacy pill | misleading | 실제 선택 Provider/routing과 무관하게 고정 | bootstrap 상태 기반 문구 |
| DC-013 | Inspector toggle/close | working-partial | accessible name 보강 완료, 모바일 panel 상호 배타 필요 | responsive + accessible |
| DC-014 | Starter `자료를 요약해줘` | misleading | 미구현 attachment가 있다고 전제 | 문구 수정 또는 Phase 3 disabled 설명 |
| DC-015 | Starter 기타 cards | working | composer만 채움 | 유지, keyboard focus 확인 |
| DC-016 | Thread header `…` | dead | accessible name은 있으나 click handler 없음 | rename/pin/archive/move/delete menu |
| DC-017 | Composer `+` | dead | accessible name은 있으나 click handler 없음 | Phase 3 disabled-with-reason |
| DC-018 | Composer `파일` | dead | click handler 없음 | Phase 3 disabled-with-reason |
| DC-019 | Send button idle | working | idle/pending accessible name 보강 완료 | state 의미 회귀 확인 |
| DC-020 | Send button pending의 square icon | misleading | disabled라 실제 stop 불가 | spinner/non-control; Phase 2 stop 설명 |
| DC-021 | Error banner close | working | accessible name 보강 완료 | focus 회귀 확인 |
| DC-022 | Work `승인하고 실행` | working | revise/reject가 없음 | approve/revise/reject 분리 |
| DC-023 | Work `실행 중지` | working-partial | plan reject와 의미 분리 필요 | cancel 의미/상태 정확화 |
| DC-024 | Provider diagnostic | working | Settings와 중복될 예정 | Settings에서도 동일 실제 route 사용 |
| DC-025 | Project create modal backdrop | partial | dialog role, trap, restore, Esc 미구현 | accessible modal primitive |
| DC-026 | Search modal backdrop/input | partial | dialog role, query, keyboard results, Esc 미구현 | accessible search dialog |
| DC-027 | Sidebar + inspector 초기 상태 | responsive defect | 작은 화면에서 둘 다 본문을 덮을 수 있음 | 850px 이하 상호 배타/안전 초기값 |
| DC-028 | `중요한 외부 작업은 승인 후 실행` 문구 | misleading | 현재 임의 외부 action 실행기는 없음 | 실제 capability 기반 문구 |

## 완료 시 기록할 값

각 행에 다음 중 하나와 증거를 추가한다.

- `working`: click/keyboard/API/result가 연결되고 E2E가 있음.
- `disabled-with-reason`: native disabled/`aria-disabled`, 구체적 이유와 목표 Phase가 보임.
- `removed`: 중복 또는 오해 surface를 제거했으며 대체 경로가 명시됨.

`dead`, `partial`, `misleading`이 남아 있으면 UI-02는 FAIL이다. 새로 추가한 control도 같은 기준을 적용한다.
