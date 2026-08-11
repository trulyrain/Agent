# Usage Monitoring Agent 실행 규격

상태: **interactive Work 구현·production 배포·Settings UI gate 통과**
작성 기준일: 2026-08-11

## 목표

Usage Monitoring Agent는 Ari가 이미 영속한 사용량 attempt를 프로젝트 단위로 분석한다.
이 역할은 Provider billing API나 구독 quota를 조회하지 않으며, 측정되지 않은 토큰·비용을
숫자 0이나 추정값으로 바꾸지 않는다.

## 신뢰 경계

- snapshot은 서버가 `threadId`, `runId`, `taskId`의 프로젝트 소유권을 확인해 만든다.
- 전역 probe, 다른 Project, 고아 또는 scope가 없는 usage entry는 제외한다.
- Agent 입력에는 snapshot 외의 대화 이력, 원래 Work objective, 승인 피드백, dependency 산출물을
  넣지 않는다. 사용자 task title/description도 telemetry 입력으로 재사용하지 않는다.
- snapshot은 원문 prompt, message, path, Thread/Run/Task ID, credential을 포함하지 않는다.
- provider/model/Agent 역할별 breakdown은 각각 최대 50행이며 생략 행 수를 별도로 제공한다.
- token 총계는 `measuredRequests > 0`, 비용 총계는 `costMeasuredRequests > 0`일 때만 제공한다.
  `unavailableRequests`와 `costUnavailableRequests`는 그대로 보존한다.
- 역할은 읽기 전용이며 workspace, shell, Git, browser 또는 외부 쓰기 권한을 새로 부여하지 않는다.
- snapshot 획득이 실패하면 Provider를 호출하지 않고 해당 task를 실패 처리한다.

## 실행 흐름

1. Planning Agent가 `usage-monitor` specialist task를 계획한다.
2. 승인 후 오케스트레이터가 exact Usage Monitoring Agent revision/provider/model/reasoning을 고정한다.
3. task 시작 시 서버가 해당 Project의 bounded aggregate snapshot을 캡처한다.
4. Agent는 측정값, 미측정 비율과 provider/model/역할별 경향만 분석한다.
5. 기존 Verifier와 Main synthesis가 실패와 unavailable 상태를 숨기지 않고 최종 응답에 반영한다.

현재 snapshot은 task 시작 시점까지 정산된 attempt만 포함한다. 같은 Run에서 더 이른 task의
사용량까지 포함하려면 planner가 dependency를 명시해 Usage Monitoring task를 뒤에 배치해야 한다.
Usage Monitoring Agent 자신의 호출 사용량은 해당 snapshot 이후에 정산되므로 그 snapshot에는
포함되지 않는다.

## 버전과 운영 범위

- Ari JSON/Agent Host DB schema, RPC protocol과 Host version 변경 없음
- 기존 UsageEntry의 측정 출처와 project attribution 계약 재사용
- interactive Work와 Scheduled Work를 지원한다. 예약 생성·명시적 재고정은 같은 exact
  Agent/package/provider/model/runtime/reasoning/permission binding을 사용한다.
- 실제 Provider 호출, 사용자 Registry mutation, credential 또는 production service 변경 없음

## 검증 결과

- 집중 회귀: 8 files / 84 tests 통과
- 전체 Vitest: 249 files 중 247 passed / 2 skipped, 1,798 tests 중 1,794 passed / 4 skipped
- app typecheck, Agent Host build, 전체 ESLint와 secret scan 통과
- 실제 Provider 호출: 0
- production build와 CurrentUser service 재활성화 통과: Host `0.4.12-ac10g12`, protocol 9,
  schema 11, Web `ok` / storage `ready`
- 실제 Settings에서 Usage Monitoring template, 선택 가능한 `usage-monitor`, 실행 연결 설명과
  활성 등록 버튼 확인. 저장하지 않아 사용자 Registry mutation 0
- 1280×720 실제 dialog viewport 안, page/dialog 가로 overflow 0, console warning/error 0
- Scheduled Work parity 집중 9 files / 91 tests와 전체 Vitest 249 files 중 247 passed /
  2 skipped, 1,798 tests 중 1,794 passed / 4 skipped
- 예약 editor 격리 production Playwright desktop/768px/360px 9/9 통과. 6개 역할과
  paused-first CRUD/rebind/conflict 및 접근성·overflow 회귀를 확인
