# AC-08 Custom Agent Platform 최종 구현 보고서

상태: **AC-08A~AC-08G 코드·격리 acceptance 완료**

기준일: 2026-08-02

## 1. 결과

Ari Settings에 loopback 전용 Agent Studio를 추가하고, 맞춤 Agent package를
`review → immutable staging → publish candidate → model evaluation → default
promotion/rollback → Work dispatch` 순서로 연결했다. 모든 durable package,
capability와 template 상태는 Agent Host가 sole writer로 관리한다.

AC-08은 다음 일곱 묶음을 포함한다.

| 단계 | 구현 결과 |
|---|---|
| AC-08A | strict manifest v1, 서버 소유 capability review, no-store same-origin API |
| AC-08B | 실제 bytes/hash/UTF-8/credential 검사와 content-addressed immutable blob |
| AC-08C | Host catalog, Agent revision publish, 평가 통과 default, exact dispatch와 rollback |
| AC-08D | 반응형 Agent Studio, package lifecycle과 Agent별 실행 정책 편집 |
| AC-08E | exact candidate/model canary, terminal replay, hash-only result와 Usage 정산 |
| AC-08F | Ed25519 Publisher 공개 키 검증과 Tool/MCP capability registry |
| AC-08G | versioned Agent team/Project template, preflight와 immutable project digest pin |

## 2. 저장과 version 경계

- Agent Host schema는 기존 v9를 유지한다. 새 상태는 generic aggregate state에
  versioned package/capability/template journal로 저장하므로 사용자 DB migration은 없다.
- `AgentPackageCatalog`는 package ID별 catalog version과 immutable version entry,
  evaluation, default digest를 가진다.
- `AgentCapabilityRegistry`에는 Publisher public key와 Tool/MCP의 server reference,
  risk/exact origin만 저장한다.
- `CustomAgentTemplateRegistry`에는 team/project template version을 저장한다.
- Ari JSON root schema는 v4를 유지하고 Project에 optional nested
  `agentTemplateBinding.schemaVersion=1`만 추가했다. 구 데이터는 그대로 읽히며 알 수
  없는 nested version은 fail closed한다.
- package content는 `storage/agent-packages/blobs/sha256`의 immutable blob이고 Host
  catalog에는 hash/reference만 둔다.

## 3. 실행과 rollback

publish 시 staged manifest와 blob을 다시 hash 검증한 뒤 새 package-backed
`AgentDefinition` revision을 만든다. 후보는 enabled 상태여도 evaluation 통과 default
또는 project pin이 아니면 dispatch되지 않는다. package Host 조회가 실패하면 일반
Agent로 silently fallback하지 않는다.

선택된 package binding은 RunTask의 `packageBinding`에 저장되고 Attempt의
Agent/model/runtime provenance와 함께 읽힌다. promotion/rollback은 catalog default만
version-fenced mutation으로 바꾼다. 따라서:

1. 기존 Run과 RunTask snapshot은 불변이다.
2. template project는 생성 시 고정된 digest를 계속 사용한다.
3. global unpinned 신규 Run만 변경된 default를 사용한다.

## 4. Agent Studio 정책

사용자는 package ID/version/역할/지침과 다음 정책을 설정할 수 있다.

- Web Search와 workspace read
- 자동 라우팅 또는 등록·활성·verified 단일 모델
- 선택적 ready Runtime 제한, 추론 강도와 fallback
- 승인 요청/나 대신 승인/전체 권한 policy ID
- 동시 작업 수, timeout, retry와 선택적 USD 예산

manual model은 필요한 `chat` 및 선택적 `tools` capability를 제공해야 한다. 서버는
publish 시 Registry reference, owner readiness, role/runtime/capability/reasoning을 다시
검증하므로 browser UI 조작으로 정책을 우회할 수 없다. 오케스트레이터는 같은 Agent의
동시 실행을 configured concurrency로 제한하고, Agent timeout signal과 retry/fallback을
각 호출에 적용한다. Run 예산과 Agent 예산이 함께 있으면 더 낮은 값을 route preflight에
사용하며 durable Host task의 max-attempt도 같은 retry snapshot에서 계산한다.

## 5. evaluation과 Usage

평가는 exact pending candidate, Agent revision과 instruction hash를 다시 확인한다.
tool이 없는 bounded correctness/safety case를 각각 한 번 호출하고 각 case의
response SHA-256, latency, provider/model, usage source와 사용량만 report에 남긴다.
응답 원문과 prompt는 catalog, log 또는 browser response에 저장하지 않는다.

실제 adapter가 제공한 token/cost는 기존 Ari Usage ledger에 call별 기록한다. telemetry가
없으면 `unavailable`을 유지한다. terminal evaluation의 같은 idempotency key replay는
모델을 다시 호출하지 않는다.

## 6. 서명과 capability 보안

- signed archive는 canonical manifest semantic payload와 Ed25519 signature를 실제
  검증한다.
- enabled trusted Publisher의 32-byte raw public key만 허용한다.
- 개인 키, credential, secret purpose와 file content는 Host registry/API에 없다.
- key ID, signature, source digest와 file hash drift는 staging 전 차단한다.
- Tool/MCP 등록은 허용 ID와 server command reference의 등록일 뿐 process 설치,
  credential 전달 또는 runtime grant가 아니다.
- package가 요구한 secret/network/tool/workspace는 중앙 policy의 상한을 넘지 못한다.

## 7. template 원자성

Project template 적용은 모든 role package가 published·evaluation-passed default인지 먼저
확인한다. 검증 실패 시 project를 만들지 않는다. 성공 시 Project, 선택적 managed
workspace와 초기 Thread를 만들고 template 및 exact role digest를 project binding에
기록한다. 후속 생성 중 오류가 나면 새 project를 rollback한다.

## 8. Acceptance

| ID | 결과 | 근거 |
|---|---|---|
| AC08-01 | 통과 | package/Agent version, project digest pin, RunTask snapshot 및 data round-trip test |
| AC08-02 | 통과 | policy/file/signature/evaluation/Host availability 부정 test와 실행 호출 0 |
| AC08-03 | 통과 | default promotion/rollback, 신규 Run 선택 변화와 기존 snapshot 불변 test |

검증 명령:

```text
npx vitest run src/agent-host/protocol.test.ts src/agent-host/service.test.ts \
  src/agent-host/custom-agent src/app/api/agent-studio src/server/agent-studio \
  src/server/runtime.package-evaluation.test.ts src/server/registry/service.test.ts \
  src/server/registry/dispatch-selection.test.ts src/server/orchestrator.test.ts \
  src/server/data-transfer.test.ts

npm run test:e2e:fast -- tests/e2e/agent-studio.spec.ts
npm run check
```

집중 회귀는 15 files / 129 tests가 통과했다. Agent Studio E2E 결과는
desktop/tablet/mobile 반응형·overflow·접근성 4 passed, viewport 중복 mutation
2 intentional skipped다. 최종 `npm run check` 결과는 다음과 같다.

- secret scan, typecheck, Agent Host build와 full lint 통과
- Vitest 170 files / 1,274 tests 통과, 1 file / 1 test intentional skipped
- Next.js production build 통과
- Gateway restart 통과: protocol 3 / schema 9, Host PID·identity·lease stable

## 9. 실제 호출과 telemetry

자동 acceptance는 격리된 model adapter로 평가 경로와 Usage 정산을 검증했으며 외부
Provider 과금 호출이나 외부 상태 mutation을 수행하지 않았다. 이 구현 작업에 사용된
Codex Agent별/model별 token telemetry는 실행 환경에서 제공되지 않으므로 측정 불가다.

## 10. 남은 운영 항목과 rollback

다음은 AC-08 코드 완료와 별개인 운영 선택 사항이다.

- 등록된 실제 Provider 모델로 package별 첫 evaluation canary 실행
- 조직 Publisher의 개인 키 외부 보관과 서명 파이프라인 운영
- MCP server package 설치 및 credential provisioning 절차
- arbitrary archive upload/decompression이 필요할 경우 별도 격리 scanner 설계
- AC-07 DNS/TLS 실제 원격 canary와 명시적 remote bind

rollback은 새 package default를 이미 평가 통과한 이전 digest로 설정한다. 기능 자체를
비활성화할 때는 package-backed Agent를 disabled 처리하되 기존 Run/Project snapshot과
content-addressed blobs는 감사·재현을 위해 삭제하지 않는다. schema migration이 없으므로
Host DB downgrade나 실제 사용자 JSON 변환은 필요 없다.
