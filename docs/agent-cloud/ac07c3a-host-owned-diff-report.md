# AC-07C3a Host-owned diff 투영 보고서

상태: **loopback diff metadata 구현, patch content 및 원격 접속 비활성**

기준일: 2026-08-01

## 결과

AC-07C3a는 완료된 Coder worktree의 변경 범위를 원격에서 확인할 수 있게 한다.
diff의 근거는 AriJsonStore metadata가 아니라 Agent Host의 durable Git Attempt와
attested source/worktree다. browser와 일반 RPC는 절대경로를 소유하지 않는다.

- Agent Host version `0.4.3-ac07c3`
- RPC `git.worktree.diff`
- remote route `GET /api/remote/runs/{runId}/diff?attemptId=...`
- exact project/run/task/attempt/base/head/state-version fence
- source workspace revision과 derived repository ID 재검증
- base ancestry와 observed HEAD 검증
- content-free numstat: relative path, additions, deletions, binary, SHA-256
- public file 500개, parsed file 10,000개, Git output 8 MiB 제한

durable schema v9와 RPC protocol v3는 유지하며 migration은 없다.

## 검증

```text
집중 검증: 5 files / 60 tests passed
전체 gate: 158 files passed, 1 skipped / 1,219 tests passed, 1 skipped
Next production build: passed
Agent Host gateway restart: PID/identity/lease epoch stable, durable event recovered
Secret scan: non-fixture credential candidate 0
```

집중 검증은 real local Git worktree, materialize 이후 numstat, Host RPC와 restart,
protocol strictness, remote authorization/ownership projection을 포함한다. skip은 저장소
기준선의 의도된 1건이다.

## 보안 경계

- patch hunk, file bytes, absolute path, Git executable/environment는 browser 응답에 없다.
- private canonical source path는 existing one-shot Host stage에서만 전달되고 즉시
  지역 변수에서 폐기한다.
- RunTask receipt와 Host Attempt가 다르면 source staging 전에 거절한다.
- repository identity가 바뀌거나 worktree가 managed direct child가 아니면 거절한다.
- base가 head의 ancestor가 아니거나 실제 HEAD가 달라지면 거절한다.
- NUL/control character, traversal, Windows absolute/drive path는 projection 전에
  거절한다.

## 의도적으로 남긴 항목

현재 production orchestrator는 clarification gate를 생성하거나 답변 원문을 실제
재계획 입력으로 소비하지 않는다. 따라서 `question.respond` endpoint는 만들지
않았다. 다음 단계는 질문 생성, open gate의 public projection, raw answer의
same-origin one-shot memory 전달, 모델 소비, answer hash만 durable resolution으로
남기는 전체 흐름이다.

WebSocket epoch disconnect, mobile PWA, TLS/private overlay와 remote bind도 여전히
비활성이다.
