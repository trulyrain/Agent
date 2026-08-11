# Deployment Proposal과 Forge 승인 경계

상태: **loopback 구현·전체 gate·production E2E 통과**
작성 기준일: 2026-08-11

## 목적

Deployment Readiness Agent의 자연어 답변을 배포 명령으로 해석하지 않고, 서버가 보유한
Run·Task·workspace·Forge 증거만으로 검토용 `DeploymentProposal`을 만든다. 이 객체는
`ready-for-review` 또는 `blocked` 상태만 표현하며 `ready-for-deploy`를 주장하지 않는다.

## 공개 계약

`DeploymentProposal`은 다음 정보만 브라우저로 투영한다.

- Deployer task와 서버 completion verification 상태
- 현재 Run의 산출물 수, Project의 검증 완료 Run 및 worktree 결과 task 수
- content-free blocker code
- rollback, 배포 전 health, 배포 후 health의 구조 검증 근거 개수와 exact payload 사용자 승인 표시
- managed workspace readback receipt의 content-free aggregate SHA-256 commitment
- Deployer Agent/provider/model 표시
- 허용된 다음 단계 `review`, `prepare-r2-forge`
- 항상 차단되는 `deploy`, `merge`, `delete`

Project/Run/Task/workspace/Forge 식별자, 파일 경로, repository, origin, credential, prompt,
모델 응답과 산출물 본문은 이 객체에 넣지 않는다. Zod strict schema를 통과하지 못한 객체는
public projection에서 제거한다. `mutation.status=not-authorized`, `executable=false`는 고정이다.

artifact 경로는 서버 내부 분류에만 사용한다. Host materialization 뒤 managed workspace를 다시
읽어 byte 수와 SHA-256을 일치시킨 transient content에서만 content-free receipt를 만든다. receipt는
commit과 모든 artifact metadata를 exact match하고 canonical SHA-256 commitment로 봉인한다.
본문은 receipt, Task metadata, Proposal, 로그 또는 브라우저 응답에 저장하지 않는다.

배포 증거 형식은 strict JSON이다. rollback은 `kind=rollback-plan`, owner, 하나 이상의 triggers,
steps, verification을 요구한다. health는 해당 `pre-deploy-health`/`post-deploy-health` kind,
`status=passed`, offset timestamp와 하나 이상의 전부-passed check를 요구한다. 이름만 일치하거나
Markdown인 파일, failed check, receipt/hash/byte/commit drift는 `unverified`이고 실행 gate를 통과하지
못한다. Proposal에는 경로·개별 hash·본문 대신 검증 개수, integrity 상태와 aggregate commitment만
투영한다. 이것은 비밀키 전자서명이 아니라 서버 readback에 대한 무결성 commitment다.

## 생성 조건

Work plan 또는 실제 task에 `deployer`가 없으면 제안을 만들지 않는다. 제안은 아래 조건 중
하나라도 만족하지 못하면 `blocked`다.

1. Deployer task가 존재하고 완료됐다.
2. 현재 Run이 완료됐다.
3. 서버 소유 completion assessment의 outcome이 `completed`이고 verification이 `passed`다.
4. 현재 Run에 worktree 산출물이 하나 이상 있다.
5. Project, workspace, Forge와 검증 완료 Work의 readiness blocker가 없다.
6. R2 Forge 검토에는 rollback/pre-health 각각 하나 이상의 구조 검증 receipt가 있고 모든 worktree
   receipt가 유효하다. post-health는 배포 뒤 충족할 후속 gate로 계속 표시하지만 R2 push/Draft
   PR·MR을 순환 차단하지 않는다.

## exact R2 Forge 흐름

```text
DeploymentProposal
  -> 사용자가 Review 확인
  -> prepare: exact R2 payload hash + evidence commitment (외부 호출 없음)
  -> 사용자가 별도 승인
  -> execute: 동일 payload hash/evidence commitment/연결 revision/idempotency 재검증
  -> Agent Host의 credential 격리 Forge adapter
  -> content-safe receipt
  -> Run별 durable Forge 승인 이력
```

- prepare와 execute는 top-level `completed`만으로 통과하지 않는다. 서버 completion assessment가
  `completed/passed`가 아니면 Registry 조회 및 Host 호출 전에 `409`로 거절한다.
- `push`는 exact workspace revision과 repository-relative path를 추가로 요구한다.
- `draft-change-request`와 `push`는 각각 별도의 exact R2 승인이다.
- R2는 rollback/pre-health를 요구한다. post-health는 실제 deploy R3의 후속 조건이며 R3 실행은
  여전히 비활성화되어 있다.
- payload hash, evidence commitment, connection revision 또는 action이 바뀌면 기존 승인은 재사용할 수 없다.
- `deploy`, `merge`, `delete` R3는 prepare에서 검토할 수 있지만 `executable=false`이며 execute는
  항상 `409`다.

## durable 승인 이력

기존 Agent Host SQLite `forge_write_actions` journal을 Run ID로 bounded 조회한다. 새 목록 RPC는
최대 100개, Web API는 최대 50개를 최신순으로 반환한다. 공개 이력에는 action 종류, R2/R3,
상태/version, Forge 표시명, exact 승인 payload hash, 외부 receipt hash, 외부 객체 ID와 시간만
포함한다. repository, connection ID, account, credential, correlation/idempotency, approval ID는
브라우저에 반환하지 않는다. 새로고침 후에도 applied/failed/reconcile-required 이력이 복구된다.

## UI 의미

Review 패널은 제안 상태, 증거 집계, 필수 확인 항목, blocker와 Agent/model provenance를 보여준다.
blocked 제안은 Draft PR/MR 준비 버튼과 modal submit을 모두 비활성화한다. modal에 표시되는
`검토 준비`는 외부 변경 승인, 자동 rollback 계획 생성 또는 health 통과를 뜻하지 않는다.
Review의 접이식 증거 안내는 세 canonical JSON 파일명과 필수 필드를 보여주며, post-health가
배포 전 R2 선행 조건이 아닌 배포 후 확인 항목임을 구분한다.

## 현재 제한

- health 증거는 구조, timestamp 형식과 모든 check의 passed 상태를 검증하지만 check 명령 자체를
  Ari가 독립 재실행했다는 암호학적 attestation은 아니다. 별도 trusted health runner와 durable
  서명 키 연결은 후속 범위다.
- 실제 deploy/merge/delete와 원격 배포는 지원하지 않는다.
- 이 계약의 자동 테스트는 격리 fixture만 사용하며 사용자 Forge에 push/PR/MR을 생성하지 않는다.
- DB schema, global Agent Host protocol/version과 credential 저장 방식은 변경하지 않는다.
  Forge v1 경계에는 read-only `forge.action.list` method만 additive하게 추가한다.

## 검증 결과

- Proposal/readiness/readback receipt/public projection/Forge route 집중 테스트 통과
- 전체 `npm run check` 통과
  - secret scan, app typecheck, Agent Host build, full ESLint
  - Vitest 253 files 중 251 passed / 2 skipped
  - 1,818 tests 중 1,814 passed / 4 skipped
  - Next production build와 Host restart canary 통과
- production Playwright Review/Run/Forge evidence/commitment/history modal desktop/768px/360px 격리 3/3 통과
- E2E 과정에서 발견한 중앙 topbar와 Workbench commandbar의 pointer overlap을 수정하고
  실제 클릭 전환으로 회귀 검증했다.
- 실제 Provider/Forge 호출과 외부 mutation: 0
- CurrentUser production 재기동 뒤 Web `ok`/storage `ready`, Host
  `0.4.12-ac10g12`/protocol 9/schema 11과 실제 Run history schema v1을 확인했다.
  기존 Run의 action은 0건이었고 private field/secret projection도 0이었다.
