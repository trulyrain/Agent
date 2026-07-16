# AC-02A Durable Agent Host 실행 규격

상태: 구현 완료
기준선: `agent-cloud-ac01` (`4b4ee86`)
브랜치: `codex/agent-cloud-ac02a`

## 범위

AC-02A는 Next.js와 실행 수명을 분리하는 최소한의 durable control plane을 구현한다.

포함:

- 별도 Node Agent Host process
- `127.0.0.1` 전용 authenticated JSON RPC
- protocol/version negotiation과 safe health
- SQLite WAL, 명시적 schema migration, integrity check와 backup
- scheduler sole-writer lease/epoch
- durable command queue와 transactional outbox
- idempotency key + canonical payload hash
- JSON v3 lossless dry-run import/checksum/rollback
- Web Gateway client와 partial-health endpoint
- crash/restart/failure-injection integration test

제외:

- OS secret store와 Provider credential UI
- Registry record의 실제 Provider hot activation
- Chat/Work mode migration
- PTY, Codex/Gemini/Claude/Antigravity process dispatch
- workspace write/delete/upload, Git/Forge write
- 원격/LAN bind

## Process와 trust boundary

```text
Browser
  -> Next.js Web Gateway
       -> Authorization bearer가 있는 loopback RPC
            -> Ari Agent Host
                 -> SQLite WAL
```

- Host는 `127.0.0.1` 외 주소에 bind하지 않는다.
- RPC token은 process environment에서만 받고 browser 응답, DB, log에 저장하지 않는다.
- health 응답은 version/state만 포함하고 경로, token, environment를 포함하지 않는다.
- Host 시작 시 DB integrity와 schema version을 검증하고 알 수 없는 미래 version이면 fail closed한다.

## SQLite schema v1

- `schema_migrations`: 적용 version/checksum/시각
- `host_instances`: Host identity와 heartbeat
- `scheduler_leases`: lease name, owner, epoch, expiry
- `durable_commands`: idempotency key, payload hash, state, result/error reference
- `queue_jobs`: 준비/실행/완료/실패 상태와 lease
- `aggregate_states`: integration test와 후속 scheduler가 사용할 versioned state
- `outbox_events`: aggregate state와 같은 transaction에서 append되는 ordered event
- `migration_runs`: JSON source hash, imported hash/count, dry-run/committed/rolled-back 상태
- `migration_records`: lossless top-level collection record와 record hash

## RPC v1

- `host.status`
- `lease.acquire`
- `lease.renew`
- `lease.release`
- `state.transition`
- `outbox.list`
- `outbox.ack`
- `migration.dryRun`
- `migration.rollback`

모든 mutation method는 request ID, idempotency key와 payload hash를 검증한다. 동일 key/동일 payload는 저장된 결과를 반환하고 동일 key/다른 payload는 conflict다.

## Acceptance mapping

- `AC02-01`: 두 connection/Host의 scheduler lease 경쟁에서 owner 하나만 성공
- `AC02-02`: state update와 outbox append 사이 failure injection 후 둘 다 commit되거나 둘 다 rollback
- `AC02-03`: 같은 command 10회 replay 시 state transition/outbox event 한 번
- `AC02-04`: 임시 JSON fixture의 dry-run/committed import checksum 일치와 rollback/round-trip
- `AC02-05`: Gateway client를 재생성해도 Host PID/DB state/lease epoch 유지

## Rollback

1. Web Gateway에서 Host feature flag를 끈다.
2. Agent Host를 정상 종료한다.
3. SQLite WAL checkpoint와 backup integrity를 확인한다.
4. `agent-cloud-ac01` tag의 기존 Next.js/AriJsonStore 실행으로 복귀한다.
5. JSON source는 migration 동안 덮어쓰지 않았으므로 그대로 사용한다.
