# AC-07 Remote PWA와 운영 보안 실행 규격

상태: **AC-07C3a Host-owned diff 투영 구현, remote bind 비활성**

기준일: 2026-07-29

## 1. 목표와 활성화 원칙

AC-07은 Ari 서버 PC를 개인 Agent Cloud처럼 원격 관리하되, 기존
loopback-only 안전 경계를 인증 없는 LAN 공개로 바꾸지 않는다.

활성화 순서는 다음과 같다.

```text
순수 device/session/policy 계약
  -> Agent Host durable schema + offline migration/rollback
  -> passkey pairing + short-lived session
  -> dedicated /api/remote projection
  -> CSRF/origin/rate-limit/WebSocket revoke
  -> mobile PWA
  -> private overlay/TLS canary
  -> remote bind opt-in
```

앞 단계의 부정 테스트가 실패하면 다음 단계를 활성화하지 않는다.

## 2. 신뢰 경계

- 브라우저는 Agent Host RPC token, Provider/Forge credential과 서버 절대경로를
  소유하지 않는다.
- remote device는 WebAuthn credential과 서버가 발급한 short-lived session으로
  인증한다.
- bearer token, CSRF secret과 pairing secret은 원문으로 DB·로그·감사 이벤트나
  browser inventory에 저장하지 않는다.
- device와 session은 각각 `authEpoch`를 고정한다. device revoke는 epoch를
  증가시키고 해당 device의 active session을 같은 transaction에서 모두
  revoke한다.
- access token rotation 뒤 이전 token과 WebSocket은 즉시 사용할 수 없다.
- remote endpoint는 기존 전체 `/api`를 재사용하지 않고 최소 projection의
  `/api/remote` allowlist만 제공한다.

## 3. 기본 원격 권한

Beta remote device의 기본 권한은 다음으로 제한한다.

- Inbox, Run, Agent, artifact metadata, diff 읽기
- 질문 응답
- R1 승인

R2 승인은 device와 session에 별도 capability가 동시에 있을 때만 허용할
후속 옵션이다. 다음은 capability 이름이 있어도 원격에서 항상 거절한다.

- R3 승인
- terminal input
- Provider/Forge credential과 Settings 변경
- Forge write
- private file 내용

`전체 권한` UI 설정은 위 강제 정책을 우회하지 못한다.

## 4. Session 정책

- idle timeout: 15분
- absolute timeout: 8시간
- pairing challenge: 5분, one-shot
- mutation: exact HTTPS origin과 CSRF proof 필수
- 접속 경로: trusted private overlay/network와 TLS 필수
- public tunnel과 임의 forwarded host는 비활성
- rate limit은 device/session/operation 단위로 적용
- revoke는 HTTP token과 열린 WebSocket 양쪽에 같은 epoch를 적용

## 5. 저장 계약

AC-07의 저장 계약은 다음을 분리한다.

- `RemoteDevice v1`
- `RemoteSession v1`
- `RemotePairingChallenge v1`
- public inventory projection
- immutable remote security audit

Agent Host durable schema v9에는 hash와 WebAuthn public credential만
저장한다. v8→v9 변경은 운영 DB를 직접 수정하는 앱 경로가 아니라 offline
backup/restore 도구로만 수행하며 exact v8 fingerprint, exclusive migration,
post-write rollback 거절과 failure restore를 검증한다.

## 6. AC-07B 현재 구현

2026-07-29 기준 다음 경계가 연결됐다.

- Agent Host schema version 9와 protocol `0.4.0-ac07`
- v8→v9 offline migration, exact backup, unchanged-image rollback과
  post-write rollback fail-closed
- credential/token/CSRF/auth epoch를 제외한 장치·세션 public projection
- version-fenced, idempotent `remote.device.revoke` Host RPC
- same-origin loopback 전용 장치/세션 inventory와 revoke 관리 API
- Settings의 장치·세션/capability/revision 확인과 explicit revoke UI
- 360px, 768px, desktop responsive/accessibility E2E

장치 폐기는 device auth epoch를 증가시키고 해당 device의 active session을
같은 Host transaction에서 모두 폐기한다. browser가 받는 장치 관리
revision은 optimistic fence 용도이며 credential과 bearer hash는 포함하지
않는다.

새 장치 연결은 이유가 표시된 disabled control이다. WebAuthn assertion
검증, dedicated remote authentication route, TLS/private overlay,
CSRF/rate-limit, WebSocket epoch disconnect와 PWA surface가 없으므로
remote bind는 계속 false다. loopback 관리 API는 remote client API가 아니다.

## 7. 중단 조건

remote authentication route, PWA install surface와 network bind는 아직
활성화하지 않는다.

다음 중 하나라도 실패하면 remote bind를 제공하지 않는다.

- 미인증 요청의 metadata 노출
- revoked/stale session 허용
- TLS/origin/CSRF/private-network 검증 우회
- R3/local-only operation 허용
- raw token/pairing/CSRF secret 저장 또는 projection
- revoke 뒤 기존 WebSocket/token 생존

## 8. AC-07C1 현재 구현

2026-08-01 기준 loopback에서만 다음 첫 slice를 연결했다.

- ES256/P-256 COSE public key 등록과 assertion 서명 검증
- exact origin/RP ID, challenge hash, UP/UV, credential ID와 sign counter 검증
- 실패 시에도 즉시 소비되는 one-shot pairing/authentication challenge
- Host-owned hash-only bearer/CSRF session, 15분 idle과 8시간 absolute expiry
- HttpOnly bearer cookie, double-submit CSRF와 이전 token을 폐기하는 rotation
- process-local bounded rate limit과 dedicated `/api/remote/auth`, `/api/remote/session`
- Settings의 loopback Passkey 등록·로그인·rotation과 새로고침 후 session 재검증

이 구현은 원격 접속 활성화가 아니다. private overlay/TLS, durable/distributed rate
limit, authenticated Inbox/Run/approval projection, WebSocket epoch disconnect와 PWA가
없으므로 `remoteBindEnabled=false`를 유지한다. 실제 OS Passkey ceremony는 사용자의
Windows Hello 환경에서 별도 수동 canary가 필요하다.

## 9. AC-07C2 현재 구현

2026-08-01 기준 인증된 최소 관리 projection을 다음 범위로 연결했다.

- Host RPC `remote.operation.authorize`가 token/CSRF 원문이 아닌 SHA-256 hash와
  operation만 받아 device/session epoch, expiry와 capability를 판정한다.
- 허용된 요청은 15분 idle expiry를 absolute expiry 안에서 sliding하고, 허용과
  거부를 secret 없는 correlation hash 감사로 기록한다.
- `/api/remote/inbox`, `/api/remote/runs`, Run 상세와 artifact manifest는
  no-store, bounded projection만 반환한다.
- provider/model, execution snapshot, task metadata, event data, workspace 절대경로와
  artifact content는 remote response에서 제외한다.
- R1 plan 승인·거절은 exact same-origin, double-submit CSRF, `approval:r1`
  capability와 명시적 confirmation을 모두 요구한 뒤 기존 durable Run 명령을 쓴다.
- R2/R3, terminal input, Settings/credential, Forge write와 private file content는
  이 API에 route가 없고 core policy에서도 계속 거절한다.

loopback은 OS 네트워크 경계가 이미 검증된 경우에만 HTTP 예외를 사용한다.
향후 non-loopback transport는 TLS와 trusted private overlay를 모두 증명해야 한다.
질문 응답과 실제 Git diff는 안전한 Host 계약이 아직 없어 성공한 척 추가하지
않았다. WebSocket revoke, mobile PWA, private TLS/overlay 및 실제 원격 canary도
남아 있으므로 `remoteBindEnabled=false`를 유지한다.

## 10. AC-07C3a 현재 구현

2026-08-01 기준 diff 조회는 다음 안전 경계로 연결됐다.

- browser는 Run ID와 public Attempt ID만 지정하며 filesystem path를 전달하지 않는다.
- Next.js는 RunTask의 Host-issued worktree receipt, Host journal Attempt와 exact
  project/run/task/base/head/state version을 교차 검증한다.
- source workspace binding과 derived repository identity가 일치할 때만 canonical
  repository path를 one-shot private stage로 Host에 전달한다.
- Host는 repository identity와 owned worktree를 다시 attestation하고 base가 head의
  ancestor인지 확인한 뒤 fixed Git `diff --numstat --no-renames`만 실행한다.
- browser에는 상대경로, additions/deletions, binary flag와 diff hash만 전달한다.
  patch hunk와 file content는 Host RPC 및 browser projection에 포함하지 않는다.
- 결과는 최대 500 files, 전체 입력은 최대 10,000 files와 기존 Git 8 MiB output
  bound 안에서 처리하며 unsafe/control-character path는 거절한다.

이는 private file content를 허용하는 기능이 아니다. 실제 patch review는 별도
분류/redaction 정책이 생길 때까지 비활성이다. clarification 응답, WebSocket revoke,
mobile PWA와 private TLS/overlay가 남아 있어 remote bind는 계속 false다.
