# AC-04 Workspace, Git, Forge 실행 규격

상태: **AC-04A~D 코드·격리 conformance, credential-isolated push/Host crash recovery와 GitHub Draft PR canary 완료, 실제 GitLab acceptance 보류**

## 목표와 순서

AC-04는 Agent 결과를 격리된 로컬 변경과 검증 가능한 artifact로 만든 뒤,
GitLab-first Forge에 연결한다. 순서는 고정한다.

1. AC-04A 로컬 repository/worktree/artifact
2. AC-04B GitLab read
3. AC-04C 승인된 remote write와 webhook
4. AC-04D GitHub parity

로컬 격리와 provenance가 검증되기 전에는 push, MR, comment, pipeline 같은
외부 상태 변경을 구현하거나 실행하지 않는다.

## 보안 경계

- browser와 LLM은 absolute repository/worktree path, Git executable, raw
  credential을 전송하지 않는다.
- Gateway가 확인한 canonical repository는 terminal과 같은 authenticated
  private staging 경계로 Host에 전달한다.
- Git executable은 설치 시 검증한 고정 경로만 trusted broker가 실행한다.
- Agent terminal 환경에는 remote credential을 넣지 않는다. fetch/push는 별도
  broker가 secret reference를 resolve한 뒤 고정 origin에만 수행한다.
- worktree root는 관리 root 아래 `attempts/<attemptId>`에서 Host가 결정한다.
  request가 path나 `--work-tree`, `-C`, `GIT_DIR`를 주입할 수 없다.
- main/external/nested/dirty/미병합 worktree는 자동 삭제하지 않는다.
- 모든 remote write는 approval ID, payload hash, idempotency key와 외부 receipt를
  하나의 durable 상태 기계로 기록한다.

## 도메인

### Repository

- `repositoryId + revision + projectId + workspaceBindingId/revision`
- canonical path는 private claim으로만 전달하고 DB/public payload에는
  hash와 byte count만 저장
- `defaultBranch`, optional fixed remote origin hash, object format
- `registering | ready | unavailable | disabled`

### Attempt Worktree

- `runId + taskId + attemptId + repositoryId/revision`
- immutable `baseSha`, Host-generated branch와 relative storage reference
- scheduler Host/creation/lease/epoch fence
- `provisioning | ready | dirty | verifying | retained | removing | removed | failed`
- current HEAD, status/diff artifact는 hash/reference로 기록

### Artifact

- `artifactId + runId + taskId + attemptId`
- `diff | test-report | validation-report | file | commit | forge-receipt`
- workspace-relative path, SHA-256, byte count, media type
- content는 content-addressed artifact root에 두고 SQLite에는 metadata만 저장

## 위험 등급

- R0: status, diff, log, local read
- R1: managed worktree create/write/commit
- R2: fetch, push, draft change request, comment, pipeline trigger
- R3: protected branch, merge, deploy, delete, permission/secret change

R2는 exact approval 또는 제한된 auto-safe policy가 필요하고 R3는 전체 권한
모드에서도 exact payload 승인이 필요하다.

## AC-04A 수용 기준

- 동일 repository의 3 attempt가 서로 다른 branch/cwd/relative storage와
  base/head provenance를 가진다.
- main, external, nested, dirty, unowned, unresolved path 삭제 요청은 모두
  side effect 전에 거부된다.
- stale base는 정책에 따라 `stop | replan`만 가능하다. 암묵적 rebase는 없다.
- Agent argv/environment/worktree 파일에 remote credential 0건.
- artifact hash/size/path가 실제 파일과 일치하며 다른 Run/Attempt에 혼입되지 않는다.
- crash/replay 10회에도 동일 worktree/action transition은 한 번만 적용된다.

## 구현 결과

Local Git/worktree/artifact, GitLab read/write, GitHub parity, approval,
webhook과 polling reconciliation 구현은
[AC-04/AC-05 구현 보고서](./ac04-ac05-implementation-report.md)에 기록한다.
2026-07-27 테스트 repository의 미리 push된 source branch로 exact R2 GitHub
Draft PR canary를 수행해 AC04-06의 실제 승인 쓰기 증거를 확보했다.
credential-isolated Git push와 AC04-09 실제 Host process failure injection은
격리 synthetic remote에서 push 1회/중복 0/restart replay stable로 통과했다.
실제 외부 credential push와 GitLab production evidence는 보류다.
