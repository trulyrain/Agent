# AC-03A Windows Process Controller 설계 초안

상태: **P0 완료 — actual Codex launch/cancel/Host-crash/Broker-crash orphan-0 감사 통과**

이 문서는 AC-03A의 production Codex Runtime을 활성화하기 전에 닫아야 하는
Windows 전용 P0 경계를 정의한다. 목표는 root PID를 종료하는 것이 아니라
Host가 시작한 모든 descendant가 cancel, timeout, shutdown, Host crash와
takeover 뒤에도 0임을 증명하는 것이다.

`CodexJsonlRuntimeSupervisor`는 명시적으로 opt-in한 Agent Host에서 설치된
LocalService Broker와 N-API channel을 사용한다. 기본 launcher는 계속
fail closed하며 실제 production spawner를 주입하지 않는다.

### 2026-07-23 현재 설치 controller 증거

설치된 restricted-service Broker와 hash-addressed N-API addon을 실제 PC에서
다시 검증했다.

- Broker SHA-256:
  `BA2B1FA71EB1328E705A7D8DC569FCE62739C8C2749A4A6C708921FC1CC1D25E`
- addon SHA-256:
  `764f4427168c9263b79361e173c1dff6cddb79592bc5f770634f98c3aecd8d23`
- protected install/pointer/version ACL, Node ABI 115, N-API 9
- fixed binary `prepare/query/resume/terminate` receipt와 client
  SID/PID/creation-time ownership 결합
- 생성 시점 `PROC_THREAD_ATTRIBUTE_JOB_LIST`, suspended arm, single resume,
  bounded Job active count와 opaque empty proof
- explicit lifecycle 10회: prepare 10, resume 5, terminate 10,
  exact PID+creation-time orphan 0
- Host process 종료 뒤 5초 bounded heartbeat timeout revoke,
  exact orphan 0
- 이전 설치본의 Broker process 강제 종료/서비스 재시작 10회와 현재 설치본의
  실제 Codex Broker 강제 종료 1회에서 exact Runtime root/Broker orphan 0,
  `KILL_ON_JOB_CLOSE`와 재시작 후 service boundary 확인
- schema-v5 journal을 AgentHostDatabase의 private sole-writer connection에
  결합하고 durable arm 전 resume 금지와 higher-epoch recovery
  claim→Broker revoke→empty finalization focused 검증

현재 설치본은 immutable bundle을 사용자 제한 token으로 실행하고 Broker가
stdin/stdout data channel과 unnamed Job을 소유하는 실제 Codex canary를 통과했다.
사용자 credential 원문은 Broker/DB/argv에 복사하지 않으며, prompt는 Host
메모리에서 stdin으로만 전달한다. 서비스 probe의 `runtimeLaunchEnabled`와
`productionReady`는 기본 launcher 의미를 나타내므로 마지막 crash audit와
rollout 결정 전까지 계속 `false`다.

### 2026-07-23 Host-owned Codex canary 및 process 감사

- Broker data channel: suspended identity → durable arm → resume → JSONL terminal
  → exact controller-bound `runtime-exit-ack` → Job empty
- 실제 Agent Host canary: `completed`, controller `empty`, terminal delivery
  claim 1건; usage input 12,226 / cached input 12,032 / output 11
- 실제 Store canary: pending → Host terminal → assistant completed + Usage 1건
  → terminal ack 1건; 독립 실행 usage input 12,506 / output 11
- 실제 Codex cancel: Broker cancellation confirmed, exact root orphan 0
- 실제 Host 강제 종료: channel loss 뒤 exact root orphan 0, Broker service 생존
- 현재 설치 hash actual Broker 강제 종료: `brokerProcessForcedExit`,
  `killOnJobCloseVerified`, exact Runtime root/Broker orphan 0,
  `serviceBoundaryReadyAfterRestart` 통과. 이 failure-injection 실행은 usage
  telemetry를 제공하지 않아 `unavailable`로 기록한다.

### 2026-07-23 격리 Codex Provider canary 증거

설치된 immutable bundle을 제한 토큰으로 실행하는 선행 호환성 검사를 프로젝트
밖의 새 빈 임시 workspace에서 수행했다. prompt는 고정 canary 한 줄을 stdin으로만
전달했고 argv, 파일, 로그에는 넣지 않았다. `--json --ephemeral
--ignore-user-config --ignore-rules --skip-git-repo-check --sandbox read-only`,
approval `never`, web search disabled를 적용했다.

- 최대 privilege 제거 + interactive SID deny-only + low integrity:
  credential 원문 노출 없이 filesystem access에서 fail closed, Provider usage 0
- 같은 제한 토큰 + medium integrity: `gpt-5.6-terra`, reasoning `low` 실제
  Provider canary 성공
- JSONL `turn.completed`와 고정 응답 확인
- 실제 측정 usage: input 10,278, cached input 0, output 12,
  reasoning output 0 tokens
- stdout/stderr 원문은 최대 4 MiB의 process memory에서만 검사하고 즉시 zeroize
- 실제 Ari workspace 파일이나 대화 내용은 전달하지 않음

credential 저장소의 mandatory label을 낮춰 low-integrity 쓰기를 허용하는 완화는
자격증명 경계를 약화하므로 채택하지 않는다. 이 선행 Provider canary 뒤
LocalService Broker user-token launch/data channel과
Store→Host→assistant/Usage→outbox 전체 canary도 별도로 통과했다. 기본-off와
마지막 Broker-crash audit 때문에 service probe는 아직
`runtimeLaunchEnabled:false`, `productionReady:false`를 유지한다.

### 2026-07-23 restricted-service boundary 실기기 증거

관리자 설치 후 `AriRuntimeBroker` launch-disabled service candidate를 실제 PC에서
검증했다.

- 설치 binary SHA-256:
  `8fefb798de05e8504b59c749405bb9a6cf404a6af391202e151db1a3fa409c23`
- account `NT AUTHORITY\LocalService`, start mode `Manual`, state `Running`
- `SERVICE_SID_TYPE_RESTRICTED`
- required privilege allowlist는 `SeChangeNotifyPrivilege`,
  `SeImpersonatePrivilege` 두 개
- explicit protected DACL과 `PIPE_REJECT_REMOTE_CLIENTS`
- pipe impersonation user SID가 installer에 고정한 Host SID와 일치
- kernel client PID를 impersonated identity로 열어 creation time 확인 후 PID를
  다시 query
- Broker/client 양쪽 PID+creation time binding이 포함된 probe receipt v3
- 사용자 실행과 별도 재실행 모두 `serviceBoundaryReady:true`,
  `failureStage:0`, 실제 Provider/model 호출 0회

이 증거는 authenticated local IPC/service principal 경계를 닫지만 process launch를
허용하지 않는다. 설치본과 probe는 계속 `runtimeLaunchEnabled:false`,
`productionReady:false`를 반환한다. immutable bundle을 관리자 ACL root에 publish하고,
native Job controller와 v5 durable journal, v2 stream adapter, crash/orphan-0 audit를
연결하기 전에는 Ari production supervisor를 활성화하지 않는다.

### 2026-07-22 launch/data protocol v2 후보

설치된 Codex CLI의 실제 형태는 `node.exe`가 `@openai/codex` JavaScript
entrypoint를 실행하고 플랫폼별 native package를 선택하는 구조다. 기존 Broker
protocol v1은 controller 수명주기만 다루며 executable/argv/workspace/stdin/stdout
전달 계약은 의도적으로 갖지 않았다. 따라서 Host에서 먼저 spawn한 뒤 Job에
귀속시키는 adapter는 생성 경쟁 때문에 금지한다.

`windows-broker-launch-v2.ts`에 production 연결 전용 후보 경계를 추가했다.

- durable/control JSON에는 bundle ID/hash, model, reasoning, read-only sandbox,
  web-search grant, workspace path hash/byte count만 허용한다.
- executable, argv, environment, credential, prompt와 raw workspace path는 strict
  schema가 거부한다. Broker는 관리자가 publish한 bundle ID만 resolve한다.
- raw workspace path와 prompt stdin, stdout/stderr는 attested local named pipe의
  별도 length-prefixed binary channel만 지난다.
- 모든 data frame은 launch binding hash, 방향, 독립 stream sequence, 1 MiB chunk
  limit에 묶이며 close 뒤 추가 frame, gap, 반대 방향 frame을 거부한다.
- binary frame owner는 성공·실패 후 header와 payload 전체를 zeroize하고 JSON 및
  inspect projection에서 bytes를 숨긴다.

이 모듈은 native named pipe/service 또는 실제 process를 아직 만들지 않는 detached
candidate다. C++ Broker가 service SID/DACL을 OS에서 검증하고 이 framing을 직접
구현한 뒤 TypeScript adapter와 교차 테스트하기 전에는 production capability를
활성화하지 않는다.

## 현재 prototype 증거

2026-07-22 사용자 승인 범위 안에서 외부 패키지 없이 Windows SDK만 사용하는
native prototype을 추가했다.

- unnamed Job과 query-back 검증된 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
- `PROC_THREAD_ATTRIBUTE_JOB_LIST`를 이용한 suspended root의 생성 시점 귀속
- `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 기반 synthetic child handle allowlist
- `CreateRestrictedToken`의 최대 privilege 제거 + `WRITE_RESTRICTED`, 현재
  사용자 restricting SID와 low mandatory integrity를 적용한 child primary token
- child environment를 `SystemRoot`, `WINDIR` 두 항목으로 제한하고 child가
  allowlist를 직접 query한 readiness receipt
- child의 Broker 대상 `PROCESS_DUP_HANDLE` 요청 실패
- 동일 사용자 DACL 한계로 child의 Broker `PROCESS_TERMINATE` 요청은 성공함을
  별도 receipt로 고정. child가 Broker를 종료하면 Job도 닫혀 자기 tree는
  종료되지만 다른 session을 중단시키는 DoS 경계는 닫히지 않는다.
- synthetic root/leaf의 `CREATE_BREAKAWAY_FROM_JOB` 실패
- root/leaf와 Windows가 함께 귀속한 `conhost.exe`를 포함한 bounded Job PID
  목록 전체의 `TerminateJobObject`/last-handle close 수렴
- Broker prototype 강제 종료 뒤 receipt에 기록된 모든 exact PID+creation time의
  orphan 0
- MSVC `/W4 /WX`, `/sdl`, Control Flow Guard, ASLR/DEP/CET 옵션 빌드
- self-test와 forced Broker crash audit **10회 연속 통과**, 실제 Provider/model
  호출 0회

소스와 재현 명령은 `native/windows-runtime-broker/README.md`에 있다. build
artifact는 Git에서 제외된 `.ari-build`에만 생성되며 설치나 시스템 설정 변경을
수행하지 않는다.

이 증거는 **production process audit가 아니다**. Broker prototype은 현재
사용자 principal에서 실행되고 synthetic child만 restricted/low-integrity token을
사용한다. authenticated Host channel, restricted service SID, immutable bundle,
durable controller journal, current-fence attestation, crash-takeover journal과
TypeScript native transport가 없다. 따라서 기존 production activation gate는
계속 모든 native 실행을 거부한다.

2026-07-23에는 production runtime launch를 활성화하지 않은 채 다음 schema/IPC
계약과 명시적 offline migration 경계를 고정했다.

- schema v5 `runtime_controllers` 후보 SQL: session+generation FK, controller ID
  uniqueness, immutable launch/Broker/channel binding, 단방향 state trigger,
  append-only/empty immutable journal, 상태별 nullable `CHECK`
- raw arm/recovery nonce와 Broker proof 대신 hash만 저장하며 prompt, workspace
  path, command, environment, credential column은 만들지 않음
- non-empty controller가 있는 RuntimeSession의 terminal 전이를 DB trigger로 거부
- local-channel attestation은 `windows-named-pipe-v1`,
  `local-machine-only`, remote-client 거부, explicit DACL, default DACL 미사용,
  `SERVICE_SID_TYPE_RESTRICTED`와 SID/process/nonce hash binding을 모두 요구
- focused schema/IPC test **2 files / 8 tests**와 Agent Host typecheck 통과
- 기존 v1→v4 경로와 분리된 v4→v5 read-only preflight: 정확한 schema v4,
  4-entry checksum/schema fingerprint, integrity/FK, stopped lease/heartbeat,
  stable source/sidecar와 hard-link 차단을 검증
- source와 별도 backup 양쪽의 독립적인 single-use proof와 재검증 identity를
  모두 요구하는 in-memory migration permit 후보. 경로 또는 identity 불일치는
  permit을 소모하고 fail closed
- v4→v5 preflight/permit/atomic apply·failure rollback/zero-write manual
  downgrade/CLI와 controller schema/journal test **6 files / 43 tests** 통과
- detached durable journal API: Host creation-time+scheduler lease fence,
  controller-version CAS, `armed-suspended → running → terminating → empty`,
  recovery claim, bounded stale-controller scan과 최소 상태 outbox를 같은
  transaction에서 처리
- recovery Host가 다시 죽는 경우를 막지 않도록 더 높은 scheduler epoch만
  현재 claim을 승계하며, 모든 claim은 별도 append-only ledger에 보존
- controller-only `empty` 공개 API를 제거하고, empty proof, controller outbox,
  RuntimeSession terminal, queue job terminal, runtime terminal outbox·delivery와
  sealed commit의 committed 전이를 하나의 SQLite transaction으로 확정
- sealed commit이 없으면 성공을 추정하지 않고
  `runtime_terminal_commit_unavailable`의 `interrupted`로 수렴. commit fence,
  canonical payload hash 또는 replay graph가 다르면 fallback하지 않고 rollback
- schema+journal/atomic-terminal focused test **2 files / 20 tests** 통과

schema v5 SQL은 `MIGRATIONS`와 `AGENT_HOST_SCHEMA_VERSION=5`에 연결했다.
기존 v1~v3→v4 cross-store coordinator는 목표 버전 4와 기존 backup 명명을
그대로 유지하고, v4→v5는 별도 offline lock, source+backup permit, EXCLUSIVE
transaction, post-image 검증과 실패 시 exact v4 restore를 거쳐야 한다. 일반 Host
startup은 v4를 자동 변경하지 않고 `migration_preflight_required`로 중단하며,
사용자가 Host를 멈춘 뒤 `npm run upgrade:agent-host:v5`를 명시적으로 실행해야
한다. 전체 Agent Host 회귀는 **39 files / 553 tests**를 통과했다.

성공한 v5에는 path를 노출하지 않는 strict receipt를 남기며, Host가 DB를 한 번도
변경하지 않아 migrated image hash가 그대로인 경우에만
`npm run rollback:agent-host:v5`가 exact v4 backup을 복구한다. 한 번이라도
post-migration write가 발생하면 `post_migration_write_detected`로 fail closed한다.
journal과 atomic terminal API는 아직 live schema의 호출 경로에 연결하지 않았고
native Broker/RPC 실행은 비활성이다.
local-channel 모듈도 전달된 OS evidence를 strict validation/hash
binding할 뿐 named pipe DACL, service token과 peer process를 직접 검사하지
않는다. 수동 downgrade, native transport와 process audit가 통과하기 전까지
production capability는 계속 `disabled`다.

2026-07-23 Agent Host용 binary probe parser/partial-read/timeout adapter는
**1 file / 9 tests**를 통과했고, C++ receipt의 tail padding도 명시적으로 0으로
초기화해 service memory가 노출되지 않게 했다. 설치 서비스 자체 `--probe`는
계속 통과했지만 Node 20 `node:net` named-pipe client의 실제 연결은 `EPIPE`로
종료됐다. 공개 Node IPC API에는 Broker가 요구하는 Win32
`SECURITY_SQOS_PRESENT | SECURITY_IMPERSONATION` open option이 없으므로
JS-only 연결은 폐기했다.

대신 로컬에 이미 설치된 Node 20 N-API header/node.lib만 사용하는 최소 native
pipe client를 추가했다. addon은 `CreateFileW`에 두 SQOS flag를 명시하고, build
manifest의 filename/SHA-256/architecture/Node ABI/N-API version을 검증한 뒤
48-byte receipt의 소유권을 TypeScript에 넘기며 양쪽 buffer를 zeroize한다.
설치된 `AriRuntimeBroker`에 대한 Agent Host 실제 probe가 성공했고
`clientSidVerified`, `clientProcessVerified`, restricted service SID, explicit DACL,
remote rejection을 모두 확인했다. 2026-07-23 후속 묶음은 addon을
`Program Files\Ari Runtime Broker\addons\<sha256>`의 versioned artifact로
publish하고 `node-addon-current.json`으로 선택하는 관리자 설치/ACL 검증 도구와
Agent Host resolver를 추가했다. resolver는 pointer·manifest의 exact schema,
SHA-256, architecture, Node ABI/N-API, regular-file/single-link, stable read,
reparse/real-path 경계를 검사한다. 설치 pointer가 하나라도 존재하면 손상 시
workspace build로 우회하지 않고 fail closed하며 production에서는 설치 pointer가
필수다. focused resolver/probe는 **2 files / 16 tests**를 통과했다.

2026-07-23 관리자 승격 설치와 독립 ACL 검증을 실제 PC에서 수행했다.
설치 pointer와 version directory 모두 protected ACL이며 write principal은
Administrators와 SYSTEM으로 제한되고, LocalService·restricted Broker service
SID·Host 사용자에는 read/execute만 부여됐다. 설치 addon SHA-256, Node ABI 115,
N-API 9와 실제 service probe도 다시 통과했다. 재현 순서는 다음과 같다.

```powershell
npm run install:runtime-broker:addon
npm run test:runtime-broker:addon-acl
npm run test:runtime-broker:node
npm run test:runtime-broker:disabled-adapter
```

설치 성공 뒤에도 addon은 probe 전용이다. Agent Host의 launch-disabled adapter는
설치 addon hash와 authenticated probe receipt를 strict JSON
`broker.describe` descriptor에 결합하되 `status=disabled`와 모든 production
capability `disabled`를 고정한다. controller mutation은 service에 전송하기 전에
`broker_disabled`로 거절하고 실제 spawn/control RPC는 0건이다. installer,
pointer, manifest, adapter와 모든 receipt는 `runtimeLaunchEnabled:false`,
`productionReady:false`를 유지한다.

## 1. 위협 모델과 확정 금지선

Runtime child는 모델 지시에 따라 임의 코드를 실행할 수 있는 untrusted process로
취급한다. child가 Host와 같은 Windows 사용자로 실행된다면 다음 항목은 보안
경계가 아니다.

- current-user DACL
- DPAPI CurrentUser
- 예측하기 어려운 named Job 이름
- root PID 또는 `taskkill`
- handle non-inheritance만 확인한 상태
- SQLite scheduler lease만 변경한 live takeover

같은 사용자 child가 Job 이름을 찾거나 다른 process의 handle을 duplicate할 수
있는 설계에서는 `KILL_ON_JOB_CLOSE`를 증명할 수 없다. 또한
`TerminateJobObject`는 호출 시점에 Job에 들어 있는 process만 종료하므로,
이전 controller owner가 살아 있고 새 process를 추가할 수 있는 상태에서 관측한
active count 0은 terminal proof가 아니다.

따라서 다음 두 조건을 production activation의 선행조건으로 둔다.

1. Runtime child와 process controller 사이에 OS가 강제하는 별도 보안
   principal/제한 token 경계가 있다.
2. 한 controller의 spawn authority는 한 시점에 정확히 하나이며, revoke가
   확인되기 전 live takeover와 resume를 허용하지 않는다.

## 2. 우선 검증할 architecture

선택한 production안은 **별도 Windows Runtime Broker service + native Job
controller**다. Broker service는 `SERVICE_SID_TYPE_RESTRICTED` service SID로
실행하고, Host IPC는 명시적 DACL을 가진 local-only named pipe로 제한한다.
기본 named-pipe DACL에 의존하지 않으며 network principal은 거부한다. 이 선택은
설계 결정일 뿐 service 설치나 시스템 ACL 변경을 승인하거나 수행한 것은 아니다.

- Broker는 전용 Windows service SID 또는 동등한 별도 제한 principal로 실행한다.
- Broker가 process 생성, Job handle, resume, terminate와 empty query의 유일한
  authority다.
- OS Job은 unnamed로 만들고 Broker 밖에 handle을 노출하지 않는다.
- child는 Broker process/pipe/handle에 접근할 수 없는 제한 token으로 실행한다.
- `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`에는 stdin/stdout/stderr만 넣고
  `CreateProcessW(bInheritHandles=TRUE)`와 각 stdio handle의 inheritable
  속성을 정확히 결합한다.
- Job에는 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`를 설정하고 breakaway 관련
  flag는 설정하지 않은 뒤 query-back 검증한다.
- Broker crash 또는 service stop으로 마지막 Job handle이 닫히면 전체 tree가
  종료된다.
- Host crash 시 Broker가 authenticated channel disconnect/heartbeat 만료를
  감지해 해당 controller를 revoke하고 terminate한다.

이 안은 관리자 설치, service SID, user-token launch 권한과 별도 broker journal이
필요할 수 있다. 다음 대안은 production 기본안이 아니라 설치 불가 환경의
fail-closed 비교 후보로만 남긴다.

- per-user restricted-token/AppContainer broker
- in-process unnamed Job + child restricted token + live takeover 전면 금지

어떤 안이든 child가 controller handle을 open/duplicate하거나 controller를
종료할 수 없다는 실제 개별 negative test를 통과해야 한다. 현재 same-user
prototype은 duplicate-handle 차단만 통과하고 terminate 차단은 실패했으므로
production 후보가 아니다. 단순 helper process, same-user named Job, PID-only
fallback은 후보에서 제외한다.

## 3. Immutable 실행 bundle

경로를 hash한 뒤 같은 경로를 spawn하는 현재 `hash-verified-mutable` 방식은
verify→spawn 교체 창이 남는다. production에서는 Broker가 소유하는
`PinnedEntrypoint` capability만 받는다.

권장 방식은 다음과 같다.

1. Codex CLI와 실행에 필요한 Node/entrypoint/package/native closure를
   versioned runtime bundle manifest로 수집
2. 모든 파일의 final path, volume/file ID, 크기와 SHA-256 검증
3. Broker 전용 staging root에 완전한 bundle을 생성하고 atomic publish
4. 활성 bundle에는 child read/execute만 허용하고 write/delete를 거부
5. Broker가 정확한 bundle manifest hash와 file handles를 launch identity에 결합
6. 절대 `lpApplicationName`, `shell=false`, PATH 검색 없는 process 생성

Codex의 동적 import와 native loader까지 manifest closure에 포함할 수 없으면
“immutable execution closure”를 주장하지 않는다. CLI 업데이트는 새 bundle과
새 revision을 만들고, 활성 controller가 0일 때만 이전 bundle을 GC한다.

## 4. Controller 상태와 2단계 spawn

JavaScript에는 raw Windows handle, token 또는 Job 이름을 노출하지 않는다.
Broker가 발급한 opaque controller ID와 process-local capability만 전달한다.

```text
prepared
  -> armed-suspended
  -> running
  -> terminating
  -> empty
```

하나의 native 호출 중간에 JavaScript DB commit을 끼우지 않는다. 다음의 명시적
2단계 API를 사용한다.

### prepare-and-bind

1. Broker가 unnamed Job과 controller를 생성
2. Job DACL/limit/non-breakaway를 query-back 검증
3. `CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT`로 child 생성
4. `PROC_THREAD_ATTRIBUTE_JOB_LIST`로 생성 시점부터 Job에 귀속
5. root PID와 process creation time, bundle identity를 확인
6. `armed-suspended` descriptor와 single-use arm nonce 반환

어느 단계든 실패하면 resume 0회, terminate/empty 확인 뒤 실패를 반환한다.

### durable arm 후 resume

1. Host가 `armed-suspended`와 arm nonce hash를 SQLite에 FULL-sync CAS
2. Host가 exact durable arm receipt를 Broker에 제시
3. Broker가 Host fence와 recovery claim을 다시 확인
4. 정확히 한 번 `ResumeThread`
5. Broker와 Host journal을 `running`으로 수렴

durable commit이 실패하거나 receipt가 일치하지 않으면 child를 resume하지 않고
terminate한다. `armed-suspended`와 `running`을 하나의 상태로 합치지 않는다.

## 5. Durable controller와 recovery claim

terminal consumer ledger가 먼저 사용하는 schema v4 다음의 Agent Host SQLite
schema v5 초안에는 최소 다음 필드가 필요하다.

| 필드 | 의미 |
|---|---|
| `session_id`, `generation` | Runtime identity와 복합 기본 키/FK |
| `controller_id` | Broker가 발급한 unique opaque ID |
| `broker_instance_id`, `broker_protocol_version`, `broker_build_hash` | recovery compatibility fence |
| `entrypoint_bundle_hash`, `launch_identity_hash` | 실행 bundle 결합 |
| `owner_host_id`, `owner_host_creation_time` | PID 재사용 방어 |
| `scheduler_lease_name`, `scheduler_epoch` | 원 실행 fence |
| `recovery_owner_id`, `recovery_epoch`, `recovery_nonce_hash` | takeover CAS |
| `root_pid`, `root_creation_time` | root identity |
| `state` | `armed-suspended`, `running`, `terminating`, `empty`; `prepared`는 Broker-local |
| `proof_kind`, `proof_hash` | 안전한 terminal 근거 |
| `version`, `created_at`, `updated_at`, 상태별 timestamp | CAS와 감사 |

각 상태별 nullable 규칙, `CHECK`, FK, controller ID uniqueness, 문자열/바이너리
크기 제한과 migration version을 명시한다. Broker가 별도 durable journal을
사용한다면 두 journal의 payload hash/nonce를 결합하고 한쪽만 진행된 crash
상태의 수렴표가 필요하다.

recovery는 먼저 current scheduler fence가
`recovery_owner_id/recovery_epoch/recovery_nonce`를 원자 claim해야 한다. 이전
Host가 살아 있으면 다음 중 하나가 확인되기 전에는 takeover를 중단한다.

- 이전 Host의 협력적 revoke ACK
- Broker가 이전 Host channel/token을 폐기하고 spawn/resume authority를
  회수했다는 ACK
- 이전 Host PID+creation time의 사망과 해당 architecture의
  last-controller-handle closure 증명

lease 만료만으로 native authority가 폐기됐다고 추정하지 않는다.

## 6. Empty proof와 terminal transaction

허용하는 proof는 Broker가 current recovery claim에 묶어 발급한 opaque
capability뿐이다.

- live controller의 terminate가 완료됨
- Job active process count와 process ID list가 모두 비어 있음
- 이전 owner의 spawn/resume authority가 revoke됨
- controller state가 CAS로 `empty`가 됨

Broker restart로 Job handle이 사라졌다면 broker instance journal,
`KILL_ON_JOB_CLOSE`, handle non-disclosure와 이전 Broker process identity의
사망을 함께 검증한다. Job 이름의 not-found나 root PID 사망만으로 empty를
인정하지 않는다.

다음 항목은 하나의 Agent Host SQLite transaction에서 확정한다.

- controller `empty`
- pending `runtime_terminal_commits`의 committed 전이 또는 정확한
  `interrupted` 결과
- RuntimeSession terminal
- queue job terminal
- runtime terminal outbox

정상 terminal envelope가 없거나 tree-empty 뒤 결과가 유실된 경우 성공을
추정하지 않고 `interrupted`로 수렴한다.

## 7. Startup, readiness와 upgrade

Host startup 순서:

1. Broker identity/protocol/build와 authenticated local channel 검증
2. 현재 Host PID와 creation time 등록
3. immutable runtime bundle pin
4. scheduler lease 획득
5. recovery claim을 통해 stale controller 전부 revoke/terminate/empty 수렴

readiness는 분리한다.

- control-plane/history/Registry read readiness
- Runtime dispatch readiness
- scheduler ownership readiness

stale controller 복구 실패는 Runtime dispatch와 scheduler를 fail closed하지만
안전한 history/Registry read surface까지 불필요하게 중단하지 않는다.

Broker/addon upgrade는 활성 또는 non-empty controller가 0일 때만 허용하거나,
이전 build descriptor를 안전하게 복구하는 명시적 compatibility adapter가
있어야 한다. v5 rollback도 모든 controller가 `empty`이고 terminal/outbox
round-trip이 확인된 경우에만 허용한다.

## 8. Crash 의미

| crash 위치 | 재시작 의미 |
|---|---|
| controller 준비 전 | child 0 |
| suspended child 생성 전 | controller revoke 후 empty |
| suspended child 생성 뒤 Host arm commit 전 | Broker terminate 후 empty |
| arm commit 뒤 resume 전 | Broker recovery claim 후 terminate/empty |
| resume 또는 output 중 Host crash | Broker revoke/terminate, `interrupted`, respawn 0 |
| Broker crash | last-handle kill을 process audit로 확인, 새 Broker instance에서 `interrupted` |
| tree empty 뒤 terminal envelope 전 | 결과 유실로 `interrupted` |
| envelope fsync 뒤 DB terminal 전 | exact terminal recovery로 1회 수렴 |

## 9. 필수 failure-injection

- verify 직후 executable/entrypoint/closure write, rename, junction 교체
- incomplete/dynamic bundle closure 거부
- child의 Broker pipe/process/Job handle open·duplicate 시도 전부 거부
- child/grandchild와 breakaway 시도를 포함한 synthetic tree
- prepare, suspended create, Job bind, arm commit, resume 각각의 실패
- Host channel disconnect와 heartbeat timeout
- 이전 Host가 살아 있는 lease takeover와 revoke ACK 유실
- Host PID 및 root PID 재사용/creation-time 불일치
- recovery claim nonce/owner/epoch, broker descriptor/build hash 변조
- terminate 뒤 늦게 생성되는 descendant 경합과 active count 0 수렴
- cancel, timeout, graceful shutdown, forced Host/Broker crash 각각 orphan 0
- 각 crash 재시도에서 session/job/outbox/spawn 중복 0
- native/Broker 누락, ABI/protocol 불일치에서 fallback 실행 0
- 마지막 단계의 실제 Codex read-only canary

## 10. 승인과 activation gate

다음 항목은 새 native/runtime 의존성과 시스템 변경이므로 사용자 승인 전
자동 설치하거나 production에 연결하지 않는다.

- C++ Node-API 또는 Broker native binary와 build/install script
- Windows service/service SID 또는 restricted-token/AppContainer 구성
- MSVC Build Tools, Windows SDK, node-gyp 또는 서명·해시된 prebuilt 공급 방식
- Broker local IPC 인증과 별도 durable journal
- synthetic process-tree crash harness
- 실제 Codex CLI canary와 runtime bundle update 정책

2026-07-23 실제 PC에서는 restricted service SID의 `AriRuntimeBroker`,
authenticated local named-pipe boundary, immutable Codex bundle ACL과
Host-owned launch/data/terminal settlement와 실제 Broker-crash orphan-0 감사가
설치·검증되었다. 서비스의 기본 runtime launch는 false이며 명시적 opt-in에서만
실행된다. `runtimeLaunchEnabled:false`, `productionReady:false`는 안전한 기본
rollout 상태이며 AC-03A 기능 검증 실패를 의미하지 않는다.

승인 뒤에도 다음 순서를 모두 통과해야 한다.

```text
security-boundary prototype
  -> architecture 선택
  -> native/Broker unit·failure-injection
  -> schema v5 migration/zero-write rollback
  -> synthetic process/handle audit
  -> TypeScript integration/full check
  -> secret scan
  -> read-only Codex canary
  -> production opt-in
```

어느 단계든 실패하면 disabled supervisor로 되돌리고 AC-03A 완료를 주장하지
않는다.

## 11. 규범 근거

- [Microsoft Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)
- [UpdateProcThreadAttribute / `PROC_THREAD_ATTRIBUTE_JOB_LIST`](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute)
- [QueryInformationJobObject](https://learn.microsoft.com/en-us/windows/win32/api/jobapi2/nf-jobapi2-queryinformationjobobject)
- [SetInformationJobObject](https://learn.microsoft.com/en-us/windows/win32/api/jobapi2/nf-jobapi2-setinformationjobobject)
- [CreateRestrictedToken](https://learn.microsoft.com/en-us/windows/win32/api/securitybaseapi/nf-securitybaseapi-createrestrictedtoken)
- [CreateProcessAsUser](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessasuserw)
- [Named Pipe security and access rights](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights)
- [`SERVICE_SID_INFO`](https://learn.microsoft.com/en-us/windows/win32/api/winsvc/ns-winsvc-service_sid_info)
