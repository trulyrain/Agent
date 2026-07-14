# Terra Phase 1 최종 보고서 양식

## 1. Outcome

- 상태: `complete | partial | blocked`
- 한 문장 결과:
- 기준 commit/tag:
- 최종 branch/commit:

`acceptance-matrix.md`에 FAIL/BLOCKED/NOT RUN이 있으면 `complete`를 선택하지 않는다.

## 2. 원자적 작업 묶음

| Bundle | 상태 | 핵심 결과 | commit/checkpoint |
| --- | --- | --- | --- |
| P1-00 Preflight |  |  |  |
| P1-01 Domain/migration |  |  |  |
| P1-02 API |  |  |  |
| P1-03 Shell/CRUD/search |  |  |  |
| P1-04 Settings |  |  |  |
| P1-05 Data Controls/Temporary/import |  |  |  |
| P1-06 Work feedback |  |  |  |
| P1-07 Responsive/a11y |  |  |  |
| P1-08 Release gate/docs |  |  |  |

## 3. 사용자가 새로 할 수 있는 일

-

## 4. 변경 파일

도메인, store/migration, API, UI, 테스트, 문서별로 묶어 설명한다. 생성 파일과 삭제 파일을 포함한다.

## 5. Schema migration과 rollback

- 이전/새 version:
- backup 위치와 naming:
- migration field/default:
- unknown/corrupt 처리:
- rollback 절차:
- 실제 사용자 데이터에 실행했는지 여부:

## 6. API 계약

| Method/path | 목적 | 주요 validation | 오류/충돌 |
| --- | --- | --- | --- |
|  |  |  |  |

## 7. Dead control 결과

- 시작: dead/partial/misleading 총 개수
- 종료: working / disabled-with-reason / removed 개수
- 남은 항목과 이유:

## 8. 검증 결과

| 명령/검사 | 결과 | test count/viewport | 증거/비고 |
| --- | --- | --- | --- |
| `npm run typecheck` |  |  |  |
| `npm run lint` |  |  |  |
| `npm test` |  |  |  |
| `npm run build` |  |  |  |
| `npm run test:e2e` |  |  |  |
| axe |  |  |  |
| secret/client payload scan |  |  |  |

## 9. 접근성·반응형 증거

- keyboard-only:
- focus trap/restore/Esc:
- 360px:
- 768px:
- desktop:
- axe critical/serious:

## 10. 보안·개인정보

- raw secret이 저장/응답/로그에 없는 증거:
- local-only와 fallback 회귀:
- Temporary content/Usage 처리:
- import/delete/recovery safety:
- 실제 Provider 또는 사용자 데이터에 접근했는지:

## 11. Import·삭제·복구 증거

- dry-run/no-write:
- ID remap/atomic commit:
- delete cascade/Usage 익명화:
- migration backup/rollback:
- interrupted/cancel 의미 보존:

## 12. 변경 편차와 남은 위험

- 계획과 달라진 점:
- 미검증 항목:
- 외부 선행 조건:
- 사용자가 결정해야 할 점:

## 13. Agent별·Model별 사용량

실행 환경이 실제로 제공한 telemetry만 기록한다. 추정값을 만들지 않는다.

| Agent/역할 | Model | 입력 token | 출력 token | 기타 측정량 | 근거 |
| --- | --- | ---: | ---: | --- | --- |
|  |  |  |  |  |  |

telemetry가 없으면: `Agent별·Model별 세부 사용량은 현재 실행 환경에서 측정 불가`.

## 14. 다음 단계 제안

Phase 1의 미완료/위험 해결을 먼저 적고, 그 뒤 Phase 2 착수 조건만 제안한다.

마지막 문장: **Phase 2는 자동 시작하지 않았습니다.**
