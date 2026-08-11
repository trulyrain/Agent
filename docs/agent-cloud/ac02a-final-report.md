# Ari Agent Cloud AC-02A 완료 보고서

작성일: 2026-07-16
브랜치: `codex/agent-cloud-ac02a`
기준선: `agent-cloud-ac01` (`4b4ee86`)
Host version: `0.1.0-ac02a` / RPC protocol `1` / SQLite schema `1`

## 판정

AC-02A Durable Agent Host 범위와 acceptance `AC02-01`부터 `AC02-05`까지 구현·검증했다. AC-02B secret store/Provider Controller, AC-02C Provider wizard, AC-02D immutable Chat/Work dispatch, AC-03 PTY/CLI runtime은 시작하지 않았다.

## Acceptance evidence

| ID | 결과 | Evidence |
|---|---|---|
| AC02-01 sole writer | 충족 | `database.test.ts`의 두 SQLite connection lease/epoch fencing, `server.test.ts`의 두 HTTP Host 동시 시작에서 scheduler owner 정확히 1개 |
| AC02-02 atomicity | 충족 | state update 직후/outbox append 직후 injected failure rollback; 별도 Node process를 open transaction 중 exit code 97로 종료한 뒤 state/outbox 모두 0 |
| AC02-03 idempotency | 충족 | 같은 key/payload 10회 호출에서 aggregate version 1, event 1개, 저장 result replay; 같은 key/다른 payload는 conflict |
| AC02-04 migration | 충족 | 임시 `AriJsonStore`가 생성한 JSON v3를 dry-run/commit/checksum/round-trip/rollback; source JSON 불변, 미래 schema fail closed |
| AC02-05 Gateway restart | 충족 | `test-agent-host-gateway-restart.mjs`가 standalone Next Gateway를 실제 종료·재시작하고 Host PID/identity/lease epoch와 durable event 유지 확인 |

## 구현 내용

### Agent Host process와 RPC

- `src/agent-host/main.ts`를 별도 Node process로 compile/run한다.
- `127.0.0.1` 전용 HTTP server에 safe `GET /health`와 authenticated `POST /rpc`를 제공한다.
- RPC bearer token은 32 bytes 이상이어야 하며 timing-safe comparison을 사용한다.
- request/response는 protocol version과 request ID를 검증한다.
- health와 Web safe DTO에 token, DB 절대경로, process environment를 포함하지 않는다.
- SIGINT/SIGTERM에서 scheduler lease를 release하고 idle HTTP connection, WAL, DB handle을 정리한다.

### SQLite WAL schema v1

- `schema_migrations`: migration checksum과 적용 시각
- `host_instances`: Host identity, PID, heartbeat
- `scheduler_leases`: owner, epoch, expiry fence
- `durable_commands`: method, idempotency key, canonical payload hash, replay result
- `queue_jobs`: durable claim/retry/timeout recovery/complete state
- `aggregate_states`: versioned state
- `outbox_events`: state와 같은 transaction의 ordered event
- `migration_runs`, `migration_records`: JSON v3 checksum, lossless snapshot과 rollback state

DB는 `foreign_keys=ON`, `journal_mode=WAL`, `synchronous=FULL`, `busy_timeout=5000`, startup `quick_check`를 적용한다. 적용된 migration checksum 변경과 미래 schema version은 fail closed하며 constructor 실패 시 handle을 닫는다.

### Durable queue와 fencing

- job ID와 canonical payload로 idempotent enqueue한다.
- active scheduler lease의 owner/epoch/expiry를 transaction 안에서 다시 검사해야 claim/complete/fail할 수 있다.
- job lease timeout은 queued 상태로 복구하며 retry delay와 attempt count를 보존한다.
- 오래된 scheduler epoch는 takeover 이후 renew/complete할 수 없다.

### Web Gateway integration

- `AgentHostClient`는 uncredentialed loopback HTTP origin만 허용하며 redirect와 무한 timeout을 거부한다.
- `/api/agent-host/health`와 기존 `/api/health`가 partial-health safe status를 반환한다.
- Host가 구성되지 않은 기존 실행은 `disabled`로 정상 동작하며 core Chat을 중단하지 않는다.
- `npm run dev:agent-cloud`는 매 실행마다 임시 RPC token을 만들어 Host와 Next dev Gateway를 함께 시작한다.

## Migration과 rollback

- migration source는 JSON schema version 3, 필수 top-level collection과 settings 구조를 검사한다.
- dry-run은 SQLite에 import record를 남기지 않고 canonical source/import checksum과 collection count를 계산한다.
- commit은 snapshot과 per-record hash를 한 transaction에 저장하고 즉시 round-trip checksum을 확인한다.
- 같은 migration idempotency key/source는 같은 run result를 반환하고 다른 source는 conflict다.
- rollback은 imported records/snapshot을 제거하고 run을 `rolled_back`으로 보존한다.
- 실제 `data/ari.json`은 읽거나 수정하지 않았으며 모든 migration test는 OS 임시 디렉터리의 `AriJsonStore` fixture를 사용했다.

운영 rollback은 Agent Host/Gateway를 중지하고 `ARI_AGENT_HOST_*` 설정을 제거한 뒤 `agent-cloud-ac01` tag의 JSON-only compatibility 경로로 복귀한다. AC-02A는 source JSON을 덮어쓰지 않는다.

## 검증 결과

- `npm run check`: 통과
  - secret scan 통과
  - Web TypeScript 통과
  - Agent Host 독립 TypeScript build 통과
  - lint 통과
  - unit/integration: 13 files, 80 tests 통과
  - Next production build 통과
  - 실제 standalone Gateway restart gate 통과
- `npm run test:e2e`: 34 통과, viewport/중복 mutation을 피하기 위한 32개 의도적 skip
- 실제 compiled Host smoke:
  - safe health `ok`
  - protocol `1`, schema `1`
  - authenticated RPC 성공
  - scheduler lease held
- process failure injection과 dual-Host test 통과
- `git diff --check` 통과

기존 Next workspace file tracing의 Turbopack NFT 경고는 유지된다. AC-01 standalone leak 검사에서 runtime/source leak은 없었고 이 경고는 workspace backend를 Host RPC로 이동할 후속 단계의 제거 대상이다.

후속 AC-10G-12 보강에서 custom server가 listener 직후 loopback health self-probe로 runtime을
초기화하도록 분리하여 이 경고를 제거했다. self-probe 성공 전에는 ready를 선언하지 않는다.

## Dependency와 보안 점검

- runtime: `better-sqlite3` `12.11.1` exact pin
- types: `@types/better-sqlite3` `7.6.13` exact pin
- 현재 Node 20.19 ABI에서 native import, WAL, transaction, backup과 process restart를 실제 검증했다.
- Node major 변경 시 native module 재설치와 전체 gate가 필요하다.
- `npm audit --omit=dev`는 moderate 2건을 보고했다. 둘 다 기존 Next -> bundled PostCSS advisory이며 `better-sqlite3` 경로는 아니다. 제안된 자동 수정은 Next 9 역다운그레이드라 적용하지 않았다.
- high/critical advisory는 0건이다.

## 알려진 제한

- 기존 Project/Thread/Message/Registry source of truth는 아직 `AriJsonStore` v3다. SQLite는 AC-02A control state와 migration shadow다.
- 기존 LLM/Work orchestrator dispatch는 아직 Next.js 인프로세스 compatibility 경로다.
- Provider credential set-only UI, OS secret store와 Registry adapter hot activation은 AC-02B 범위다.
- Chat/Work immutable mode와 exact Registry dispatch는 AC-02D 범위다.
- Codex/Gemini/Claude/Antigravity PTY/process session은 AC-03 범위다.
- `dev:agent-cloud` launcher는 Web Gateway 종료 시 자신이 시작한 Host도 종료한다. 독립 Windows startup/service 등록은 명시적 opt-in 운영 단계다.
- 현재 SQLite file 자체의 at-rest encryption은 제공하지 않는다. 사용자 profile ACL과 디스크 보호가 필요하다.

## 사용량

이 구현 작업의 Agent별·Model별 token telemetry는 실행 환경에서 제공되지 않아 **측정 불가**다. 외부 LLM Provider canary를 호출하지 않았고 임의 사용량을 추정하지 않았다.

## 다음 단계

AC-02B를 시작할 기술적 기준선은 마련됐지만 자동으로 시작하지 않는다. 다음 단계는 Windows secret store ADR와 set-only credential API를 먼저 구현한 뒤 Provider Controller/AdapterFactory와 실제 API Provider hot activation으로 진행한다.
