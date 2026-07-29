# AC-07B loopback 원격 장치 관리 기반 보고서

상태: **구현 및 격리 검증 완료, 원격 접속 비활성**

기준일: 2026-07-29

## 결과

AC-07B는 원격 포트를 여는 단계가 아니라 안전한 원격 인증을 추가하기 전에
필요한 durable state와 로컬 관리 경계를 완성한 단계다.

- Agent Host schema `8 → 9`, protocol `0.4.0-ac07`
- exact v8 manifest/fingerprint를 요구하는 offline migration과 backup
- migration 직후 unchanged image rollback, application write 이후 rollback 거절
- pairing/device/session/audit hash-only journal
- browser-safe device/session projection과 장치 관리 revision
- authenticated Host RPC의 장치/세션 조회와 idempotent revoke
- same-origin loopback 전용 관리 API
- Settings의 장치, session, capability, revision과 incident revoke UI

장치 폐기는 expected revision을 비교한 뒤 device auth epoch를 올리고 해당
device의 모든 active session을 같은 SQLite transaction에서 종료한다. 같은
operation ID의 HTTP 재시도는 Host idempotency key와 exact payload로 결합된다.

## 보안 경계

- 장치 credential, public-key material, auth epoch, bearer/CSRF hash는
  browser response에 포함되지 않는다.
- 관리 API도 loopback과 same-origin을 요구하며 `cache-control: no-store`다.
- 입력은 strict Zod schema로 검증한다.
- 새 장치 pairing control은 이유와 함께 disabled다.
- dedicated remote API, WebAuthn assertion, TLS/private overlay,
  CSRF/rate-limit와 WebSocket epoch disconnect는 아직 없다.
- 따라서 `remoteBindEnabled=false`이며 LAN/public tunnel로 bind하지 않는다.

## 검증

집중 검증:

```text
npx vitest run \
  src/app/api/remote-access/remote-access-routes.test.ts \
  src/agent-host/remote/remote-access-rpc.test.ts \
  src/agent-host/remote/remote-access-journal-v9.test.ts \
  src/agent-host/schema-upgrade/host-database-v9-upgrade.test.ts

4 files / 15 tests passed
```

UI E2E:

```text
npx playwright test tests/e2e/remote-access-settings.spec.ts

desktop / tablet / mobile: 3 passed
serious·critical accessibility violation: 0
blocking horizontal overflow: 0
```

전체 저장소 게이트:

```text
npm run check

secret scan passed
typecheck / Agent Host build / lint passed
Vitest 154 files passed, 1 skipped
1,194 tests passed, 1 skipped
Next.js production build passed
Gateway restart: protocol 3 / schema 9, PID·Host identity·lease stable,
durable event recovered
```

라우트 부정 테스트는 hostile origin과 만료된 revoke 확인을 거절하고 Host를
호출하지 않음을 확인한다. Host RPC 테스트는 inventory에 credential/token/
CSRF가 없고 같은 revoke replay가 단 한 번의 상태 전이만 만드는지 검증한다.

## 운영 전 migration과 rollback

운영 Agent Host를 중지하고 백업 위치를 확인한 뒤 다음 명령만 사용한다.

```powershell
npm run upgrade:agent-host:v9
npm run rollback:agent-host:v9
```

rollback은 migration 뒤 application write가 없는 exact migrated image에서만
허용된다. write가 발생했다면 백업 보존 후 자동 rollback을 거절하므로 운영
데이터 복구 절차를 별도로 결정해야 한다. 앱 코드나 테스트가 실제 사용자 DB를
직접 수정하지 않는다.

## 다음 단계

AC-07C는 다음 순서를 지킨다.

1. WebAuthn registration/assertion과 one-shot pairing
2. short-lived session rotation과 CSRF/rate limit
3. dedicated authenticated `/api/remote` 최소 projection
4. WebSocket auth epoch와 revoke 즉시 disconnect
5. private overlay + TLS canary
6. mobile Inbox/Run/approval/diff PWA
7. 모든 부정 테스트 통과 후에만 opt-in remote bind

AC07-01~04는 위 항목이 실제 원격 E2E에서 통과하기 전까지 미충족이다.
