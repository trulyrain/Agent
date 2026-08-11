# Trusted Deployment Health Runner 실행 규격

상태: **immutable bundle·최소 Git ACL·durable R2 journal·Review UI 구현, 전체 gate와 실제 canary 통과**
작성 기준일: 2026-08-11

## 목적

Deployment Readiness Agent가 작성한 health JSON을 그대로 승인 근거로 사용하지 않고,
Ari가 소유한 immutable 실행 파일이 exact workspace와 loopback 서비스 상태를 다시 검사한 뒤
Host가 content-free attestation으로 정규화한다. 이 attestation은 배포 명령이나 사용자 승인이
아니며 R2 Forge 승인에 자동으로 권한을 부여하지 않는다.

## 고정 실행 계약

- Tool ID: `mcp:deployment-health`
- operation: `deployment.health.run`
- command ref: `server-command:mcp:deployment-health`
- adapter: `mcp-stdio`
- workspace access: `read`
- risk/approval: `R2` / 매 invocation `always`
- 입력: `{schemaVersion:1, profileId, phase, expectedCommitSha}`만 허용
- 현재 첫 profile: `ari-loopback-production-v1`
- 네트워크 대상: bundle에 고정된 `127.0.0.1:3100/api/health`와
  `127.0.0.1:3210/health`만 허용

브라우저나 모델은 command, endpoint, shell, environment, path 또는 check 목록을 입력할 수 없다.
사용자가 exact approval payload hash를 승인한 뒤에만 Host invocation을 실행한다. 일반
Managed Tool model round-trip은 R2를 허용하지 않으므로 이 runner도 모델의 임의 tool call로
동기 실행할 수 없다.

## 신뢰 경계

1. Agent Host가 capability/runtime revision, package/policy provenance, input hash와 byte 수를
   durable invocation journal에 고정한다.
2. Windows Runtime Broker가 catalog ID/revision, immutable bundle manifest hash, workspace
   canonical path hash, invocation/policy/input/credential 집합과 launch nonce를 exact binding한다.
3. runner는 restricted user token, kill-on-job-close job, read-only workspace claim으로 실행된다.
4. MCP 원본 result는 strict schema, 요청 profile/phase/commit 일치, check 집합·시간·aggregate
   status를 검증한다.
5. Engine은 이 Tool에 sanitizer가 없으면 `invalid_output`으로 종료한다. 원본 result는 artifact,
   journal, 로그, browser response에 저장하지 않고 정규화 직후 메모리를 0으로 덮어쓴다.
6. 저장되는 값은 bundle identity, Host provenance, content-free check 결과와 canonical SHA-256
   commitment뿐이다.
7. 배포 workspace는 서버 설치 bootstrap이 고정한다. Runtime Broker에는 소스 트리 상속 RX를
   주지 않으며 저장소 루트와 `.git` 경로의 traverse, `HEAD`, 현재 loose ref 또는
   `packed-refs`의 비상속 read만 허용한다.

`host-journal+immutable-bundle-v1`은 비밀키 전자서명이 아니다. Host journal과 설치 bundle을
동시에 신뢰하는 local attestation 경계다. OS 보호 durable signing key와 외부 검증 가능한 서명은
별도 후속 acceptance이며 현재 구현으로 주장하지 않는다.

## 현재 profile의 check

`ari-loopback-production-v1`은 다음 고정 check만 수행한다.

1. `git-head-match`: broker가 고정한 workspace의 HEAD가 승인 입력 commit과 일치
2. `web-loopback-health`: `http://127.0.0.1:3100/api/health`가 제한 시간 안에 HTTP 200
3. `agent-host-loopback-health`: `http://127.0.0.1:3210/health`가 제한 시간 안에 HTTP 200

두 HTTP check는 status code뿐 아니라 최대 64 KiB 본문에서 Ari Web의 `status=ok`과
`storage=ready`, Host의 `status=ok`, protocol 9, schema 11 marker를 함께 확인한다.

응답 본문, workspace 경로, stdout/stderr, repository/origin, credential과 secret은 attestation에
포함하지 않는다. 하나라도 실패하면 전체 status는 `failed`다. failed attestation은 진단 증거일
뿐 통과 증거가 아니다.

## 단계와 운영 변경

- 완료: strict input/result/attestation schema, immutable catalog binding, sanitizer-before-store,
  sanitizer 부재·request/result/runtime drift의 fail-closed 테스트
- 완료: `deployment-health-1.0.1-win32-x64` Program Files bundle/catalog 설치, manifest/catalog/
  executable hash와 protected ACL 검증, 실제 Runtime Broker launch 및 root/descendant orphan 0
- 완료: 현재 production capability/runtime을 `R2`/`always`/`read`로 등록·probe·활성화
- 완료: Run 기반 서버 소유 commit·provenance로 prepare→exact approval→execute하고 content-free
  attestation을 Host journal에서 재시작 readback하는 임시 DB canary
- 완료: Review에서 pre/post prepare, commit/payload hash 검토, 승인 후 실행, bundle/commitment 이력 표시
- 사용자 승인 필요: 각 실제 Run의 pre/post health 실행 버튼에서 매번 exact R2 승인
- 아직 없음: 실제 Provider/Forge 호출, 외부 배포, merge/delete, DB schema 또는 Agent Host
  protocol/version 변경

## 완료 조건

- native bundle의 initialize/tool call 및 pass/fail fixture 검증
- 설치 artifact hash/manifest/catalog/ACL 검증
- Runtime Broker 실제 launch와 process orphan 0
- exact R2 prepare→approve→execute 및 restart readback
- Deployment Proposal이 private field 없이 trusted pre/post health commitment를 표시
- 전체 `npm run check`, production E2E, secret scan 통과

현재 native/install/Broker/orphan/durable journal/Review 조건과 전체 `npm run check`, 최신
production 재배포 검증을 모두 충족했다. 최종 gate는 Vitest 254 passed/2 skipped files,
1,829 passed/4 skipped tests, secret scan, typecheck, Agent Host build, full lint, Next production
build와 Host restart canary를 통과했다. 재배포 후 실제 설치 Broker 검증은 고정 check 3개,
root/descendant orphan 0을 확인했고, 격리된 임시 DB canary는 exact R2 승인, content-free artifact,
원문 인자 저장 0과 재시작 journal readback을 확인했다. runner usage telemetry는 제공되지 않으므로
UI/API도 `unavailable`을 보존한다.
