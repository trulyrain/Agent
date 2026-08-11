# Deployment Readiness Agent 실행 규격

상태: **Interactive/Scheduled Work 구현·전체 회귀·production 배포 완료**
작성 기준일: 2026-08-11

## 목표

Deployment Readiness Agent(`deployer`)는 완료된 Ari Work를 외부 서비스로 전달하기 전에
배포 준비 조건, health check, rollback 계획과 승인 증거를 검토한다. 이 역할은 배포 실행기가
아니며 현재 기준선에서는 외부 배포, merge, delete, push 또는 change request 생성을 수행하지 않는다.

## 서버 소유 준비도 snapshot

Agent 입력에는 Project별로 집계한 다음 정보만 전달한다.

- Project 활성/보안 등급
- 연결된 workspace 수, ready/write/git-worktree 수
- 사용 가능한 Forge 종류와 ready/credential-ready 수
- completed/verified/failed/active Run과 completed/failed/worktree-result Task 수
- 허용된 제안 종류, 차단된 R3 action과 필수 증거 목록
- 준비 조건이 부족할 때의 bounded blocker code

Project/Run/Task/workspace/Forge ID, 이름, root path, repository, origin, 계정, credential reference,
prompt 또는 산출물 본문은 snapshot에 포함하지 않는다. `completed-and-verified-work`는 Run의
`completionAssessment.outcome=completed`와 `verification.status=passed`가 모두 확인된 경우만
충족한다.

## 실행 경계

1. planner가 `deployer` specialist task를 생성한다.
2. 승인 시 exact Agent/package/provider/model/reasoning binding을 기존 Work provenance에 고정한다.
3. 서버가 요청 Project의 readiness snapshot을 task 시작 시 캡처한다.
4. snapshot을 얻지 못하면 Provider 호출 전에 task를 fail closed한다.
5. Deployer에 설정된 package tool/workspace grant가 있더라도 실행 요청에서는
   `managedToolIds=[]`, `toolAllowlist=[]`, `workspaceDir=undefined`로 강제한다.
   Task metadata에는 package가 요청한 grant와 별도로 `effectiveExecutionBoundary`를 기록해
   실제 적용 권한이 없음을 구분한다.
6. 결과는 검토 가능한 준비도·rollout·health·rollback·exact approval 제안이며 실행 영수증이 아니다.
7. 기존 Verifier와 Main synthesis가 blocker와 미검증 조건을 최종 응답에 보존한다.
8. 완료 뒤 서버가 durable Run/Task/readiness 증거로 strict `DeploymentProposal`을 만들고
   Review UI에 투영한다. 이 객체는 언제나 non-executable이며 자연어 결과를 승인으로 사용하지 않는다.

## Scheduled Work

예약 editor와 strict Web schema, Host composition, durable graph, Store projection 및 Runtime은
`deployer`를 canonical specialist 역할로 지원한다. frozen composition과 replay no-recall 계약은
기존과 동일하며, 예약 실행에서도 외부 mutation과 workspace/tool 접근은 차단된다.

## Forge와 승인 경계

- 기존 R2 `push`, `draft-change-request` 등은 별도의 exact payload 준비·승인·Host 실행 경계를 사용한다.
- `deploy`, `merge`, `delete`는 R3이며 prepare 응답에서 `executable=false`로 표시한다.
- R3 execute 요청은 exact hash가 맞아도 Web에서 `409`로 거절하고 Host를 호출하지 않는다.
- Deployer의 자연어 결과나 package manifest는 Forge 승인 또는 capability grant가 아니다.
- Forge prepare/execute는 top-level 완료 상태 외에 서버 completion assessment의
  `outcome=completed`, `verification.status=passed`를 모두 요구한다.

구조화된 제안과 exact 승인 흐름은
`docs/agent-cloud/deployment-proposal-approval-spec.md`를 따른다.

## 버전과 운영 영향

- JSON/SQLite schema, Agent Host protocol/version 변경 없음
- credential 저장/조회, 외부 Provider/Forge 호출, 실제 deployment mutation 없음
- loopback-only와 기존 provider partial-health 계약 유지

## 현재 검증

- readiness projection, Deployment Proposal, Interactive/Scheduled Work와 Registry/Provider/Forge
  집중 회귀 통과
- Scheduled Work 7-Agent terminal/replay 통합: 통과
- production Playwright desktop/768px/360px: 9/9 통과
- 전체 Vitest: 252 files 중 250 passed / 2 skipped, 1,812 tests 중 1,808 passed / 4 skipped
- app typecheck, Agent Host build, 전체 ESLint, secret scan 통과
- CurrentUser 정상 stop에서 listener/writer 0 및 secret projection 0을 확인하고 재활성화했다.
  실제 health는 Host `0.4.12-ac10g12`, protocol 9, schema 11, Web `ok`, storage `ready`다.
- 실제 public Registry에서 enabled `Deployment Readiness Agent` 1개를 확인했다.
- 실제 Provider/Forge 호출, 사용자 Registry/Schedule mutation, 외부 배포: 0
- Deployment Proposal/Forge history focused production Playwright: desktop/768px/360px 3/3 통과
