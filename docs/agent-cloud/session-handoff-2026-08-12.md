# Ari 다음 세션 인계 기록 — 2026-08-12

## 기준선

- 작업 branch: `codex/ac03a-codex-runtime`
- 이 문서를 포함한 현재 작업 트리를 기준선 커밋으로 고정한다.
- 운영 방식: Windows CurrentUser scheduled task, loopback Web `127.0.0.1:3100`, Agent Host
  `127.0.0.1:3210`
- Agent Host: `0.4.12-ac10g12`, protocol 9, database schema 11
- Web health: `status=ok`, `storage=ready`
- 실제 사용자 DB나 workspace를 migration/E2E fixture로 사용하지 않았다.

## 이번 기준선에 포함된 주요 결과

1. AC-10 Scheduled Assistant의 scope fence, notification outbox/consumer, schema v11 전환과
   CurrentUser production bootstrap을 보존했다.
2. Deployment Readiness Agent를 Interactive/Scheduled Work에 연결하고 content-free readiness
   snapshot, strict completion assessment, non-executable Deployment Proposal을 구현했다.
3. Forge R2 push/Draft PR·MR prepare/execute는 exact payload/evidence commitment와 durable receipt를
   재검증하며, R3 deploy/merge/delete는 계속 review-only다.
4. Trusted Deployment Health Runner를 immutable Windows stdio bundle과 Runtime Broker에 연결했다.
   브라우저는 path/commit/provenance를 정할 수 없고, 서버가 완료·검증된 Run 증거와 현재 Git
   commit으로 exact invocation을 만든다.
5. Runtime Broker에는 소스 트리 전체 RX를 주지 않고 repository root/`.git` traverse와
   `HEAD`/현재 ref의 비상속 read만 부여했다.
6. Review UI에 pre/post health 준비, exact commit/payload hash 승인, content-free attestation
   이력을 추가했다. private path/raw result/package/policy hash는 공개하지 않는다.

## 마지막 검증 결과

- `npm run check`: 성공
  - secret scan, typecheck, Agent Host build, full lint 성공
  - Vitest 254 passed/2 skipped files
  - 1,829 passed/4 skipped tests
  - Next production build 및 Agent Host restart canary 성공
- Trusted Health Review production E2E: desktop/768px/360px 3/3 성공
- `npm run test:runtime-broker:deployment-health`: 성공
  - 실제 설치 Broker 실행, immutable bundle 검증, 고정 check 3개 통과
  - exact root orphan 0, job descendant orphan 0
- `npm run test:agent-host:deployment-health`: 성공
  - 격리 임시 DB, exact R2 승인, durable journal, restart readback 성공
  - raw arguments persisted=false
  - external Provider calls=0, external Forge mutations=0
- runner usage telemetry: `unavailable` — 추정값을 만들지 않는다.

## 다음 세션 시작 순서

1. `AGENTS.md`와 `docs/agent-cloud/README.md`, `acceptance-matrix.md`, `work-breakdown.md`,
   `trusted-deployment-health-runner-spec.md`를 읽는다.
2. `git status --short --branch`로 이 기준선 이후 변경이 없는지 확인한다.
3. `Invoke-RestMethod http://127.0.0.1:3100/api/health`와
   `Invoke-RestMethod http://127.0.0.1:3210/health`로 production 상태를 읽기 전용 확인한다.
4. 서비스가 중지된 경우에만 `npm run start:agent-cloud:user-tasks`를 사용한다. 기존 listener나
   writer가 살아 있으면 먼저 원인을 확인하고 중복 기동하지 않는다.

## 다음 작업 우선순위

1. 실제 사용자가 완료한 Deployment Readiness Work Run에서 Review의 pre-health
   prepare→exact R2 승인→execute→새로고침 이력을 수동 검증한다. exact R2 승인은 사용자가 직접
   승인해야 하며 자동 실행하지 않는다.
2. 실패 health attestation의 사용자 진단 UX를 보강하되 path, raw result, stdout/stderr와
   credential을 노출하지 않는다.
3. 현재 `host-journal+immutable-bundle-v1` 신뢰 경계 다음으로 OS 보호 durable signing key와
   외부 검증 가능한 서명의 별도 acceptance를 설계한다. 기존 attestation을 전자서명으로
   과장하지 않는다.
4. DNS/TLS 실제 원격 canary, remote bind, 외부 deploy/merge/delete는 별도 명시적 승인 전까지
   시작하지 않는다.

## 보안 및 운영 제한

- `.env.local` 내용을 출력하거나 수정하지 않는다.
- credential, repository private identifier와 사용자 입력 원문을 문서·로그·브라우저 응답에
  남기지 않는다.
- 실제 Provider/Forge 상태 변경, CLI 로그인, 키 발급/폐기는 사용자 승인 없이 수행하지 않는다.
- production 서비스는 loopback-only를 유지한다.
- 작업 트리에는 사용자와 이전 세션이 함께 만든 대규모 변경이 포함되므로 reset/clean이나
  관계없는 포맷을 수행하지 않는다.
