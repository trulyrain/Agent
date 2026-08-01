# AC-09A Managed Tool Runtime Binding 구현 보고서

상태: **AC09-01/02 충족, AC-09 전체 진행 중**
검증일: 2026-08-02

## 구현 결과

- Agent Host에 schema v1 `ManagedToolRuntimeRegistry` aggregate를 추가했다.
- 기존 AC-08 `AgentCapabilityRegistry`는 변경하지 않고 exact revision으로 참조한다.
- `tool.runtime.get/configure` RPC와 loopback same-origin
  `/api/agent-studio/tool-runtimes` GET/POST를 연결했다.
- stdio는 등록된 `server-command:*`, HTTP는 등록된 exact HTTPS origin만 허용한다.
- R3 구성은 거절하고 R2는 invocation마다 승인하는 정책만 허용한다.
- 새 profile은 `unprobed / probe_required / dispatchReady=false`, 비활성 profile은
  `disabled / disabled_by_user / dispatchReady=false`로 고정된다.
- Web projection은 command reference, endpoint origin, credential slot ID를 제거하고
  slot 개수와 실제 health 상태만 반환한다.

## 데이터와 보안 경계

- Agent Host DB schema version은 9로 유지된다. generic versioned aggregate를 사용해
  SQLite table migration은 없다.
- runtime registry schema는 1이며 알 수 없거나 손상된 payload는 integrity error로
  fail closed한다.
- raw credential, prompt, tool output, workspace path, argv를 받거나 저장하지 않는다.
- 이번 단계에는 probe, process spawn, network request, credential 해제와 invocation이
  없다. 따라서 실제 Tool 호출과 Provider 호출은 0이다.
- AC-07 remote bind와 DNS/TLS canary는 계속 비활성·보류다.

## 검증

집중 검증:

```text
npx vitest run \
  src/agent-host/tools/managed-tool-runtime-journal.test.ts \
  src/agent-host/tools/managed-tool-runtime-rpc.test.ts \
  src/app/api/agent-studio/tool-runtimes/route.test.ts \
  src/agent-host/protocol.test.ts

4 files / 43 tests passed
```

전체 게이트:

```text
npm run check
secret scan passed
typecheck / Agent Host build / full lint passed
Vitest 173 files passed, 1 skipped / 1,282 tests passed, 1 skipped
Next.js production build passed
Agent Host restart passed: protocol 3 / schema 9
```

의도된 skip 한 건은 기존 기준선과 동일하다.

## Acceptance

| ID | 판정 | 근거 |
|---|---|---|
| AC09-01 | 충족 | capability revision/kind/command/origin/R2·R3 drift 부정 테스트와 Host RPC |
| AC09-02 | 충족 | 공개 mutation으로 ready를 만들 수 없고 모든 신규 profile이 dispatch 불가 |
| AC09-03~09 | 미충족 | credential/probe/invocation/browser/UI/orchestrator/recovery 후속 구현 필요 |

## Rollback

새 API와 `tool.runtime.*` RPC를 제거하고 `managed-tool-runtime-registry` aggregate를
읽지 않으면 기존 AC-08 동작으로 돌아간다. 기존 capability/package/template aggregate,
Run snapshot과 Ari JSON은 변경하지 않는다. 데이터 삭제는 rollback 조건이 아니다.

## 다음 단계

AC-09B에서 set-only credential slot과 bounded probe를 구현한다. probe가 성공해도
바로 Agent invocation을 허용하지 않고, AC-09C의 supervisor/lease/approval/output
검증이 연결된 뒤에만 `dispatchReady=true` 전이를 도입한다.
