# AC-05 운영 수용 기록 — 2026-07-29

## 범위와 상태

이 문서는 격리된 Host Attempt worktree에서 materialization 전에 작성하는 bounded local artifact 제안본이다. 이 문서는 자체 최종 commit, 파일 크기 또는 SHA-256 값을 주장하거나 포함하지 않는다. materialization 뒤 별도 Host 영수증이 첨부되기 전까지 해당 값들은 pending이다.

push, PR, 배포는 이 작업 범위에 포함되지 않는다. 이 문서만으로 외부 쓰기 부재가 독립적으로 입증되지는 않는다.

## 역할별 책임

| 역할 | AC-05 책임 | 현재 증거 상태 |
|---|---|---|
| Research Agent | 제공된 대화 맥락을 기준으로 수용 기준과 증거 공백을 분석 | 분석 보고서 제공됨; 도구 기반 측정 없음 |
| Coder Agent | 이 문서 제안본 작성 | materialization 전 문서 작성 |
| Verifier Agent | 파일, 크기, SHA-256, Git/worktree provenance를 독립 재측정 | pending |
| Main Agent | 역할별 증거를 검토하고 최종 수용 여부 결정 | pending |

## 수용 기준 및 현재 판정

| 기준 | 현재 상태 | 필요한 증거 |
|---|---|---|
| 지정 경로의 문서 artifact | pending materialization | Host 영수증과 Verifier 파일 확인 |
| 파일 크기 일치 | pending | Host 측정값과 Verifier 독립 측정값 |
| SHA-256 일치 | pending | Host 영수증 및 Verifier 재계산 값 |
| Git HEAD/commit 일치 | pending | `git rev-parse HEAD` 결과와 Host 영수증 |
| 격리된 Attempt worktree provenance | pending | worktree/branch 상태의 독립 확인 |
| 재부팅 복구 | 미제공 | 재부팅 후 복구 증거 |
| Runtime Broker channel | 미제공 | channel 활동 증거 |
| 최신 plan revision | 미제공 | revision 식별자와 적용 증거 |
| 역할별 provenance | 미제공 | Research/Coder/Verifier/Main별 기록 |
| telemetry | 미측정 | 실제 측정값 |
| push/PR/배포 부재 | 미입증 | 외부 쓰기 부재에 대한 Host 증거 |
| 문서 내부 일관성 | 조건부 충족 | Host 영수증 대기 상태와 모순 없는 최종 검토 |

## Host 영수증 대기 항목

materialization 후 Host 영수증에는 최소한 다음 항목이 포함되어야 한다.

1. 정확한 Attempt worktree 경로와 문서 상대 경로
2. materialized 파일의 byte 크기
3. materialized 파일의 SHA-256
4. 실제 Git HEAD commit과 branch/worktree 식별 정보
5. materialization 시각 및 책임 주체
6. push, PR, 배포 등 외부 쓰기 수행 여부

Host 영수증은 이 문서에 아직 첨부되지 않았다. 따라서 이 문서는 Host 측정값을 사실로 재진술하지 않는다.

## Verifier 독립 검증 요구

Verifier Agent는 Coder 또는 Host가 제공한 값을 그대로 수용하지 않고 다음을 독립적으로 확인해야 한다.

- 지정 상대 경로에 문서가 존재하는지
- 파일 byte 크기
- SHA-256 재계산 결과
- `git rev-parse HEAD` 결과
- worktree 및 branch provenance
- 문서 본문과 Host 영수증의 일관성
- 재부팅 복구, Runtime Broker, plan revision, telemetry, 역할별 provenance 및 외부 쓰기 부재 증거의 존재 여부

## 알려진 생산 수용 공백

현재 제공된 근거만으로는 독립 파일시스템 측정, SHA-256 재계산, Git/worktree 검증, 재부팅 복구, Runtime Broker channel, 최신 plan revision, 역할별 provenance, telemetry, 외부 쓰기 부재 증거 및 Host 영수증이 모두 미제공 또는 미검증 상태다.

이전 날짜의 문서, 크기, hash 또는 commit은 본 2026-07-29 artifact의 증거로 전용될 수 없다. 또한 materialization 또는 Host 영수증이 pending인 상태에서 이를 verified로 표기해서는 안 된다.

## 최종 수용 판정

**AC-05 production acceptance: 보류.**

이 문서의 bounded local artifact 제안은 완료 대상으로 제시되지만, production acceptance는 Host materialization 영수증과 Verifier의 독립 검증, 그리고 위 수용 공백의 증거가 모두 제공된 뒤 Main Agent가 결정해야 한다.
