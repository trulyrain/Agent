# Windows Runtime Broker prototype

This directory contains the approved AC-03A native security-boundary
prototype. It is an audit executable, not a production Runtime Broker.

The prototype verifies, with synthetic child processes only:

- an unnamed Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`;
- creation-time binding through `PROC_THREAD_ATTRIBUTE_JOB_LIST`;
- an explicit inherited-handle allowlist;
- a child primary token with maximum privileges disabled, the interactive SID
  changed to deny-only, and low mandatory integrity;
- a child environment containing only `SystemRoot` and `WINDIR`;
- denial of child `PROCESS_DUP_HANDLE` access to the Broker;
- an explicit same-user limitation receipt proving that the child can still
  obtain `PROCESS_TERMINATE` access to the Broker;
- descendant membership and blocked `CREATE_BREAKAWAY_FROM_JOB`;
- `TerminateJobObject` convergence to an empty Job;
- descendant termination when the last Job handle closes;
- descendant termination after the broker process is forcibly terminated.

It intentionally does not advertise the production Broker protocol or bypass
the TypeScript activation gate. It has no authenticated Host channel,
service identity, immutable bundle, durable controller journal, current-fence
attestation, authenticated local IPC, or crash-takeover journal. The Broker
itself still runs as the current user, so this prototype is not a production
security boundary even though its synthetic children run with a restricted,
low-integrity token.

Build output goes to the ignored `.ari-build` directory. Normal build and
synthetic tests do not install a Windows service, change system configuration,
access Ari user data, or invoke Codex or another model.

From the repository root:

```powershell
.\scripts\build-windows-runtime-broker-prototype.ps1
node .\scripts\test-windows-runtime-broker-prototype.mjs
npm run build:agent-host
node .\scripts\test-installed-codex-runtime-bundle.mjs
npm run build:agent-host
node .\scripts\publish-installed-codex-runtime-bundle.mjs
.\scripts\build-windows-runtime-broker-service.ps1
```

두 번째 audit은 설치된 Windows Codex native closure의 경로 없는 manifest를
만들고 모든 파일을 다시 hash해 동일함을 검증한다. source 경로는 출력하지 않으며
파일을 복사하거나 ACL을 변경하지 않고 실제 Provider/model도 호출하지 않는다.
publisher는 같은 manifest를 `.ari-build/runtime-bundles`의 임시 sibling에 복사해
전부 재검증한 뒤 atomic directory rename으로 publish한다. 이 workspace 산출물은
ACL이 강화된 production 설치본이 아니며, 성공 receipt도 `aclHardened:false`,
`installed:false`를 명시한다.

`ari_windows_runtime_broker_service.cpp`는 다음 production OS 경계를 실제로
검증하기 위한 **launch-disabled service candidate**다.

- `SERVICE_SID_TYPE_RESTRICTED`가 process token의 enabled SID와 restricting SID
  양쪽에 존재하지 않으면 service ready를 거부한다.
- named pipe는 `PIPE_REJECT_REMOTE_CLIENTS`와 explicit protected DACL을 사용하고
  SYSTEM, LocalService, service SID와 설치 시 고정한 Host 사용자 SID만 허용한다.
- 연결 뒤 OS가 제공하는 client PID를 열어 creation identity를 확인하고 pipe
  impersonation token의 user SID가 설치 시 Host SID와 정확히 같은지 검증한다.
  LocalService에서 사용자 process를 직접 열지 않고 먼저 authenticated pipe client를
  impersonation한 뒤 PID를 열며, client와 Broker 양쪽의 process creation time을
  probe receipt v3에 결합해 PID 재사용을 거부한다. 인증 실패 receipt는 민감한
  SID/token/path 대신 bounded numeric stage와 완료된 검증 bit만 반환한다.
- bounded overlapped I/O와 stop cancellation을 사용하며 현재 허용 명령은 고정된
  probe 하나뿐이다. executable/argv/workspace/prompt/process spawn은 받지 않는다.

따라서 빌드 결과와 probe는 `runtimeLaunchEnabled:false`,
`productionReady:false`를 유지한다. 별도 installer 검토와 실제 restricted service
probe 전에는 이 후보를 설치하거나 Ari에서 활성화하지 않는다.

관리자 설치와 rollback은 각각
`scripts/install-windows-runtime-broker-service.ps1` 및
`scripts/uninstall-windows-runtime-broker-service.ps1`에 격리했다. installer는
workspace에서 빌드한 exact hash만 Program Files 아래 고정 위치로 stage/publish하고
상속을 끊은 ACL, LocalService, restricted service SID와 수동 시작을
적용한다. 서비스 privilege allowlist는 `SeChangeNotifyPrivilege`와 pipe client
인증에 필요한 `SeImpersonatePrivilege` 두 개로 제한한다. 설치 직후에도 runtime
launch는 비활성이다. 설치 후 `node
scripts/test-windows-runtime-broker-service.mjs`가 OS 경계 probe를 수행한다.
failure action은 실제 Job controller가 launch-enabled가 되는 단계에서 Win32 API로
원자 설정하며, 현재 launch-disabled probe 설치에서는 구성하지 않는다.

`ari_windows_conpty_job_canary.cpp`는 설치본이나 Provider를 건드리지 않는
AC-03B native primitive canary다. OS 임시 디렉터리와 같은 canary 바이너리의
고정 synthetic child만 사용하며, 다음을 실제 Windows API로 검증한다.

- `CreatePseudoConsole`과 `ResizePseudoConsole`
- stdin/VT stdout의 bounded 양방향 전달
- `PROC_THREAD_ATTRIBUTE_JOB_LIST`를 통한 suspended process의 creation-time
  Job Object 결합
- `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
- child exit 뒤 Job active process count 0

`npm run test:conpty:native-job`으로 빌드·실행한다. 성공 receipt도
`runtimeLaunchEnabled:false`, `productionReady:false`다. 이 canary는 authenticated
service pipe의 terminal control/data channel, allowlisted PowerShell profile,
durable terminal controller journal 또는 crash takeover를 구현했다고 주장하지
않는다.

관리자 보호 bundle publish는 approved manifest hash를 필수 입력으로 받는
`scripts/install-codex-runtime-bundle.ps1`가 담당한다. installer는 canonical
manifest payload를 독립 재계산하고 모든 source/staging/installed file의 hash와
크기를 확인하며 reparse/path traversal을 거부한다. 기존 bundle ID는 덮어쓰지
않고, Program Files 아래 protected ACL에서 Administrators/SYSTEM만 write할 수
있다. 설치 후 `scripts/test-installed-codex-runtime-bundle-acl.ps1`로 전체 파일과
ACL을 재검증한다. 이 단계도 process launch를 활성화하지 않는다.

`--restricted-codex-read-only-canary`와
`--restricted-codex-read-only-medium-canary`는 명시적으로 실행할 때만 실제 Codex
Provider를 호출하는 진단 모드다. 둘 다 프로젝트 밖의 새 빈 `C:\tmp` 디렉터리를
working directory로 사용하고, 고정 canary prompt를 argv가 아닌 stdin으로만
보내며, `--json --ephemeral --ignore-user-config --ignore-rules
--skip-git-repo-check --sandbox read-only`를 적용한다. stdout/stderr는 최대 4 MiB의
메모리에서만 처리하고 결과 원문을 출력하지 않으며 검사 직후 zeroize한다.

2026-07-23 실기기 결과는 다음과 같다.

- restricted + low-integrity: Codex 초기화 중 filesystem access 거부, Provider
  usage 0. credential 저장소의 mandatory label을 낮추는 완화는 적용하지 않음.
- restricted + medium-integrity: 빈 workspace canary 성공, JSONL
  `turn.completed`와 고정 응답 확인. `gpt-5.6-terra`, reasoning `low`, 실제
  input 10,278 / output 12 / reasoning output 0 tokens.

이는 CLI/auth/Provider 호환성 증거이지 Host-owned production 증거가 아니다.
서비스의 runtime launch와 data channel은 계속 비활성이고, 실제 Ari workspace
내용은 canary에 전달하지 않았다.

The test fails closed unless token/integrity/environment checks, Broker handle
duplication denial, the known same-user termination limitation, the explicit
terminate path, last-handle close, and forced Broker-process termination all
match the receipt and converge to zero live synthetic Job members. Recording
`sameUserBrokerTerminationAllowed: true` is an intentional proof that this
prototype is not production-safe, not a security success. The ready receipt
includes every bounded Job PID and its process creation time so failure cleanup
cannot terminate a reused PID. Token creation must be audited outside
application sandboxes that intentionally reject Windows token APIs; no
elevation or system configuration change is required.
