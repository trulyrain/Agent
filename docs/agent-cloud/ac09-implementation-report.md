# AC-09 Managed Tools & Browser Runtime 구현 보고서

상태: **AC-09A~G 운영 완료**
작성 기준일: 2026-08-02

## 구현 결과

- Agent Host가 capability-bound runtime, credential metadata, invocation lease와
  Browser session의 sole writer다.
- credential 원문은 loopback same-origin set/replace에서만 받고 OS 계정 암호화
  저장소에 둔다. Web/Host state는 configured count와 revision만 본다.
- MCP HTTPS는 exact origin, redirect 거부, 10초 probe, 60초 invocation, 2 MiB
  output 한도, strict UTF-8/JSON 검증과 중앙 redaction을 적용한다.
- runtime은 `unprobed -> probed -> ready`를 분리하며 활성화 전 dispatch하지 않는다.
- invocation은 project/thread/run/task/attempt generation, package digest, policy hash,
  capability/configuration/runtime revision과 input hash/count를 고정한다.
- R2와 `always` 정책은 exact approval payload hash 없이는 실행하지 않는다.
- 취소/restart는 durable terminal state로 수렴하며 늦은 adapter 결과는 stale
  completion으로 정산되지 않는다.
- Browser는 허용 HTTPS origin, path/title hash, content-addressed capture metadata만
  저장하며 restart의 active session은 자동 재실행 없이 interrupted로 정규화한다.
- Browser 로그인 cookie는 package digest와 exact HTTPS origin에 묶인 opaque reference로
  DPAPI에 저장한다. Host만 session open 직전에 복호화하며 Chromium에는
  HttpOnly·Secure·SameSite=Strict로 주입한다.
- Agent Studio에서 HTTP/stdio capability, credential, probe와 activate 상태를
  구성·관측한다. Workbench Alt+9는 Tool/Browser 실행 이력과 Agent, Provider,
  Model, Tool/runtime/capability revision을 표시한다.

## 검증 evidence

- TypeScript production build 통과.
- Host/route/orchestrator focused Vitest에서 credential 비노출, exact approval,
  origin drift, secret-shaped input, cancel stale settlement, restart interrupted,
  Browser origin/path hash와 artifact hash를 검증했다.
- Playwright focused gate: 14 passed / 10 viewport-specific skipped. Agent Studio와
  Tools & Browser surface를 desktop 1440, tablet 768, mobile 360에서 검증했고
  serious/critical accessibility violation과 horizontal overflow는 0건이다.
- 2026-08-02 격리된 실제 Codex CLI canary에서 `gpt-5.4-mini`로 package-bound
  Work 모델→Host Tool→모델 왕복을 3회 연속 완료했다. 모델 요청은 총 6회였고
  CLI가 보고한 사용량은 input 78,954 / output 569 / total 79,523 token이다.
  구독 기반 CLI의 USD 비용은 별도 측정할 수 없으며 응답의 estimated cost는 0이었다.
  Tool 결과에 넣은 동적 authorization canary는 redaction 뒤 모델에 전달됐고 임시
  SQLite/artifact 전체 byte scan에서 원문 누출 0건을 확인했다.
- 같은 날 실제 Chat production composition도 `gpt-5.4-mini`로 3회 연속 완료했다.
  Chat은 하위 Agent나 숨은 Work Run을 만들지 않고 선택된 Main Agent package의 R0
  read-only Tool만 답변 ID 기반 ledger에 결합했다. 모델 요청은 6회였고 CLI가 보고한
  사용량은 input 79,997 / output 548 / total 80,545 token이며 동적 authorization
  canary의 임시 Web store/Host SQLite/artifact 원문 누출은 0건이다.
- 같은 날 관리자 승인으로 Runtime Broker 서비스가 Ari Host 사용자 SID에 다시
  바인딩되었고 일반 사용자 probe가 통과했다. 불변 MCP canary bundle
  `mcp-stdio-canary-1.0.1-win32-x64`와 exact catalog를 보호 ACL로 설치한 뒤 실제
  MCP stdio probe 1회와 invoke 3회를 완료했다. cancel과 Agent Host `SIGKILL` 모두
  exact root/Job descendant orphan 0, credential output leak 0이었고 crash 뒤 service
  boundary도 정상으로 재확인됐다.
- 같은 날 실제 Playwright Chromium과 Windows DPAPI를 사용한 Browser 로그인 canary에서
  cookie가 exact HTTPS request에 전달되었다. safe DOM, SQLite/WAL, artifact, Chromium
  argv와 DPAPI ciphertext byte scan의 원문 누출은 모두 0이었고 raw credential은 RPC나
  durable session schema에 존재하지 않았다.

## 운영 gate

| 항목 | 상태 | 완료에 필요한 evidence |
|---|---|---|
| MCP stdio supervisor | 충족 | protected catalog/bundle attestation, 별도 `ARI2MCP10`/`AMCP`, restricted token·Windows Job Object와 actual probe/invoke 3회, cancel/Host crash root·descendant orphan 0, credential output leak 0 통과 |
| production Browser adapter | 충족 | 격리 Playwright Chromium 실제 탐색·screenshot·DOM-safe capture, Host 강제 종료 descendant 3개/orphan 0, DPAPI cookie 실제 request 통과 |
| model Tool round-trip | 충족 | package-bound Work·Chat production composition, 실제 Codex 각 3회, 요청별 사용량과 UI ledger 충족 |
| 전체 secret canary | 충족 | MCP credential output 0, Tool SQLite/artifact 0, Browser safe DOM/SQLite/artifact/argv/DPAPI ciphertext leak 0 |

외부 package나 임의 Provider를 활성화하지 않고 설치된 보호 bundle과 격리된 실제
Chromium/DPAPI canary로 모든 항목을 확인했다. 따라서 AC-09 전체를 완료 판정한다.

## Rollback

이 변경에는 Agent Host DB schema migration이 없다. 새 aggregate는 독립 타입이며
기존 Chat/Work/RuntimeSession 경로를 바꾸지 않는다. runtime을 disabled로 구성하거나
해당 credential을 삭제하면 dispatch가 fail closed한다. 코드 rollback 시 기존 AC-08
package/capability registry와 AC-09A unprobed 기준선은 보존해야 한다.

## 후속 진행 기록: MCP stdio 사전 경계

- 보호된 설치 root 아래 command catalog의 realpath, junction/symlink, 크기, exact
  SHA-256과 strict schema를 검증하는 loader를 추가했다.
- 공식 MCP stdio lifecycle과 newline-delimited JSON-RPC를 bounded session adapter로
  구현하고 fragmented/malformed/oversized/truncated 입력을 검증했다.
- Codex용 Broker 프로토콜과 구분되는 `AMCP` v1 launch binding/data frame을 추가했다.
  binding에는 executable, argv, environment, raw credential/input/path가 들어갈 수 없다.
- 이 사전 경계 시점에는 application composition에 supervisor를 주입하지 않았다. 따라서 당시 변경은
  안전한 native 구현 계약과 synthetic evidence이며, Windows service Job Object의 실제
  MCP process cancel/Host crash/orphan-0 canary 전에는 MCP stdio 운영 완료가 아니다.
- durable Tool invocation의 Run/Task/Attempt provenance와 input hash/count를 adapter에
  전달하고 process open 직전 runtime/capability/policy revision drift를 재검증한다.
  probe/invoke별 Broker launch plan과 workspace resolver 경계를 추가했다. 이후 native
  transport와 opt-in production composition은 아래 후속 묶음에서 구현했다.

## 후속 진행 기록: MCP stdio production composition

- `ARI_MANAGED_MCP_STDIO_LAUNCH=1`과 exact catalog path/SHA-256이 함께 있을 때만
  protected catalog 및 모든 immutable Tool bundle의 manifest/file hash를 검증하고
  stdio adapter를 production registry에 주입한다. 기본값은 계속 비활성이다.
- native Broker에 Codex/Terminal과 분리된 `ARI2MCP10` 요청과 `AMCP` v1 channel을
  구현했다. Web/package는 executable, argv, environment를 전달할 수 없고 Broker가
  `Program Files/Ari Runtime Broker/tool-bundles/<bundleId>/bin/mcp-server.exe`만
  suspended + restricted user token + kill-on-close Job Object로 실행한다.
- credential은 owned binary frame으로만 Broker에 전달되어 child 환경 구성 직후 모든
  Host/Broker 임시 Buffer가 zeroize된다. stdout/stderr는 bounded frame이며 cancel,
  channel loss, service stop과 timeout은 Job 전체를 종료한다.
- native `/W4 /WX` 빌드, Agent Host typecheck, 집중 테스트와 ESLint를 통과했다.
  관리자 승인 뒤 Runtime Broker를 Ari Host 사용자 SID에 바인딩해 교체하고
  `mcp-stdio-canary-1.0.1-win32-x64`를 보호 ACL로 설치했다. 실제
  `test:mcp-stdio:canary`는 probe 1회, invoke 3회, cancel/Host crash exact
  root·descendant orphan 0, credential output leak 0과 crash 후 service boundary
  ready를 통과했다. C++ canary stdio는 Windows CRLF 변환을 막도록 binary mode로
  고정하고 기존 불변 bundle을 덮어쓰지 않고 새 버전으로 게시했다.

## 후속 진행 기록: Production Browser

- 기존 Playwright Chromium을 사용하는 Host-owned production adapter를 추가했다.
  `ARI_MANAGED_BROWSER_LAUNCH=1`에서만 활성화되며 기본값은 계속 fail closed다.
- session마다 격리 context를 생성하고 exact HTTPS origin 이외의 navigation과
  subresource, redirect를 차단한다. download, popup, service worker와 TLS 오류 우회도
  허용하지 않는다.
- safe DOM은 bounded text/headings/link projection만 반환하고 중앙 redaction을 거친다.
  screenshot과 projection은 기존 content-addressed artifact 경계로 저장된다.
- 2026-08-02 실제 Chromium canary에서 HTTPS navigation, 10,438-byte PNG와 267-byte
  safe DOM capture가 성공했다. 단위 검증에서는 cross-origin 차단, secret canary
  redaction과 Host shutdown resource close를 확인했다.
- 별도 Host child에서 실제 Chromium process tree descendant 3개를 관측한 뒤 Host를
  `SIGKILL`하고 PID+creation date 동일성으로 7.5초 동안 재검사한 결과 orphan 0을
  확인했다. `test:managed-browser:host-crash`가 이 evidence를 재현한다.
- Browser session 계약에는 raw credential slot/cookie를 추가하지 않았다. 대신 package
  digest와 allowed origin에서 Host가 opaque reference를 결정하고 DPAPI envelope를 메모리로
  해제한다. adapter는 owned Buffer를 Chromium context에 주입한 뒤 close/shutdown에서
  zeroize하며 safe DOM에도 같은 값을 중앙 redaction한다.
- Agent Studio의 Managed Browser 로그인 설정은 게시 package version, exact HTTPS origin,
  cookie 이름과 set-only 값을 받는다. 새 `GET`은 복호화 없이 파일 존재 여부만 반환하고
  저장/교체/삭제 응답에 credential 원문을 포함하지 않는다.
- 실제 DPAPI/Chromium cookie canary는 request 전달, strict cookie 속성, safe DOM/SQLite/
  artifact/argv/ciphertext 원문 누출 0을 통과했다.
- Browser disconnect 시 adapter가 소유 session/context를 즉시 폐기하고, 다음 실패한
  navigation/capture는 durable session을 `failed`로 정규화한다.

## 후속 진행 기록: Tool result와 모델 round-trip

- redaction을 통과한 Tool 결과를 2 MiB 이하 content-addressed artifact로 저장한다.
  invocation에는 blob reference, media type, hash/count만 남기며 raw 결과를 durable
  aggregate나 outbox에 넣지 않는다.
- private Host RPC는 completed invocation의 exact result hash와 artifact bytes의
  hash/count를 다시 검증한 뒤 base64 transport로 반환하고 읽은 Buffer를 zeroize한다.
- same-origin Web route는 invocation ID만 받아 Host가 보유한 expected hash로 다시 읽으며,
  blob reference를 공개하지 않는다. Tools & Browser 패널에서 이 redacted 결과를 펼쳐
  hash/count와 함께 확인하고 닫을 수 있다.
- 서버 Managed Tool bridge는 반환 bytes를 다시 검증·strict UTF-8 decode한다. 구조화된
  `tool_calls/final` round-trip engine은 Agent의 exact Tool/operation allowlist를 검사하고
  최대 4개 독립 호출을 병렬 실행한 뒤 결과를 `tool` message로 모델에 재주입한다.
- Agent Studio runtime 설정은 허용 operation 이름을 명시적으로 저장한다. Host는 durable
  invocation을 만들기 직전에 이를 다시 검사하며, 기존 목록이 없는 runtime은 읽을 수는
  있지만 재구성 전에는 Tool 호출을 준비할 수 없다.
- Agent package 작성기는 Host capability registry의 활성 Managed Tool을 선택해
  `requestedTools`에 봉인한다. prepare/staging review도 같은 Host-derived policy를 사용해
  등록되지 않은 Tool 요청은 게시 전 차단한다.
- 평가를 통과한 package version의 `requestedTools`를 Work Agent 선택에 고정하고 durable
  Attempt가 package digest, attempt generation과 server-owned policy hash를 발급한다.
  정확히 일치하는 R0/R1, `risk-gated`, ready runtime만 구조화 모델 라운드트립에 들어간다.
- 각 모델 요청은 Web usage에 별도로 기록하고 durable Attempt에는 합산 token/cost를
  정산한다. 승인 필수/R2/R3/runtime drift는 모델을 호출하기 전에 차단한다.
- 실제 Codex CLI `gpt-5.4-mini`를 사용한 3회 round-trip은 모두 완료됐다. 각 round는
  구조화 Tool 요청 1회, Host의 exact allowlist 실행 1회, Tool 결과를 반영한 최종 모델
  합성 1회로 구성됐으며 총 6개 모델 요청을 요청별 telemetry로 수집했다.
- 이 canary는 임시 Host DB/workspace와 서버 등록 R0 built-in fixture만 사용했다.
  실제 MCP stdio process나 Browser credential 경계를 대신하지 않는다.
- Chat은 선택된 Main Agent package/model/policy hash와 답변 ID에서 파생된 전용 ledger
  ID에 고정된다. R1/R2/R3, approval-bound, runtime drift, Provider/model drift는 첫 모델
  호출 전에 차단하고 Tool 실행이 포함된 Chat은 자동 retry/fallback하지 않는다.
- 실제 Codex Chat→R0 Tool→Chat 3회에서 정확히 3개 invocation과 6개 모델 usage를
  기록했다. 답변의 `Tool n` 증거는 desktop/tablet/360px에서 같은 ledger를 우측
  Tools & Browser 패널에 열었고 horizontal overflow는 0이었다. 이 결과로 AC09-08은
  충족했다. 이후 실제 MCP stdio와 Browser process/credential gate도 모두 통과했다.
