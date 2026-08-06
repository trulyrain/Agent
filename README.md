# Ari Agent

Ari는 개인 PC에서 실행하는 로컬 우선(local-first) 개인 업무 에이전트입니다. 브라우저에서 프로젝트를 만들고, `Chat`으로 빠르게 대화하거나 `Work`로 목표를 맡기면 Main Agent가 계획을 세우고 하위 Agent를 조정해 진행 상황과 결과물을 보여주는 것을 목표로 합니다.

> 현재 버전은 **단일 사용자용 MVP**입니다. 기존 대화·설정 metadata는 로컬 JSON 저장소에 유지하면서, 선택적 Ari Agent Host가 SQLite WAL의 lease·durable queue·outbox와 opt-in Codex/terminal/Forge 실행을 별도 process에서 소유합니다. 실제 외부 Forge acceptance와 범용 Provider parity, 강한 OS 수준 sandbox는 아직 후속 단계입니다. 인터넷이나 사내 LAN에 그대로 공개하지 마세요.

## Chat과 Work

| 모드 | 알맞은 요청 | 동작 방식 |
| --- | --- | --- |
| Chat | 질문, 아이디어 정리, 짧은 분석, 이어지는 대화 | 하나의 대화 흐름에서 낮은 지연시간과 단일 모델 응답을 우선합니다. 필요한 경우 제한된 도구를 호출할 수 있습니다. |
| Work | 조사, 구현, 문서 작성, 여러 단계가 필요한 목표 | 지속되는 Run을 만들고 계획, 하위 작업, Agent 실행, 승인, 결과물과 사용량을 추적합니다. 작업은 중간 상태와 근거를 남깁니다. |

두 모드는 같은 프로젝트와 대화 기록을 사용하지만 완료 기준이 다릅니다. Chat은 답변이 결과이고, Work는 검증 가능한 작업 상태와 결과물(artifact)이 결과입니다. 자세한 구분은 [아키텍처 문서](docs/architecture.md)를 참고하세요.

## Phase 1에서 현재 사용할 수 있는 기능

- Project와 대화를 생성·이름 변경·고정·보관/복원·이동·삭제하고 JSON/Markdown으로 내보낼 수 있습니다.
- 최근 대화는 Project 아래에서 접고 펼칠 수 있으며, 제목과 메시지 본문을 Project·상태·모드 필터로 검색해 기존 세션을 이어갈 수 있습니다.
- Temporary Chat은 일반 기록·검색·Project export에서 제외되고 닫기 또는 보존기간 만료 시 정리됩니다.
- Work 계획을 승인하기 전에 수정 요청하거나 거절할 수 있고, 승인 후 전문 Agent 실행 상태와 사용량을 확인할 수 있습니다.
- Settings에서 theme, 한국어 UI, IANA timezone, 글자 크기, 고대비, 동작 줄이기, routing/privacy, 모델/추론 강도, 비용 경고와 Temporary 보존기간을 저장할 수 있습니다.
- Provider/모델 선택과 명시적 연결 점검, 로컬 PC 정보 조회 승인 정책이 서버에서 동작합니다. 키와 내부 환경 변수 이름은 browser payload에 노출하지 않습니다.
- 메뉴·대화상자·검색은 keyboard와 focus 복귀를 지원하며 360px, 768px, desktop viewport에서 검증했습니다.

Phase 1 검증 결과는 [acceptance matrix](docs/implementation/terra-phase-1/acceptance-matrix.md)와 [최종 보고서](docs/implementation/terra-phase-1/final-report.md)에 기록합니다. Streaming, 메시지 편집/재생성/분기, 파일 첨부와 강한 실행 sandbox는 이후 단계입니다.

## Agent Cloud AC-01에서 추가된 기능

- Settings의 Agent Registry에서 Provider, Model, Runtime, Agent를 별도 객체로 추가·수정·비활성화하고 Codex/Gemini/Claude Code/Antigravity를 서버에서 독립 점검할 수 있습니다.
- 모든 신규 Run은 실제로 선택된 Agent·Runtime·Model revision, 요청/해석 model·reasoning과 policy hash를 snapshot으로 고정합니다.
- Project 설정에서 서버 관리 workspace를 만들거나 서버 PC의 로컬 폴더를 read-only로 연결할 수 있습니다.
- 상단 `Files`에서 lazy tree와 검색을 사용하고 Markdown/JSON/text/code/image/PDF를 여러 preview tab으로 열어 정렬·닫기·세션 복원할 수 있습니다.
- 파일 API는 traversal, Windows drive/UNC/device/ADS와 symlink/junction root escape를 차단합니다. 브라우저 업로드·이름 변경·삭제는 아직 비활성화되어 있습니다.
- token/cost는 측정 출처를 함께 기록하며 telemetry가 없으면 0이 아니라 `측정 불가`로 표시합니다.
- Settings의 `Git 저장소`에서 GitHub/GitLab Access Token을 서버 PC의
  Windows DPAPI 저장소에 등록할 수 있습니다. 완료 Work에서는 exact R2
  payload와 SHA-256을 검토·승인한 뒤 Draft PR/MR을 요청합니다.

구현 범위와 검증 evidence는 [AC-01 완료 보고서](docs/agent-cloud/ac01-final-report.md)를 참고하세요.

## Managed Tools & Browser Runtime 현황

- 서버 소유 MCP stdio 실행은 protected catalog와 immutable bundle을 검증하고 Windows
  Runtime Broker의 restricted user token 및 kill-on-close Job Object 안에서만 실행한다.
- 2026-08-02 실제 MCP canary에서 probe 1회, invoke 3회, cancel과 Agent Host crash의
  exact root·descendant orphan 0, credential output leak 0을 통과했다.
- managed Browser의 실제 탐색·capture와 Host crash orphan 0, package/origin-bound
  DPAPI cookie의 실제 Chromium 전달을 통과했다. safe DOM, SQLite, artifact, process
  argv와 DPAPI ciphertext에서 credential 원문 누출은 0건으로 AC-09를 완료했다.

세부 결과는 [AC-09 구현 보고서](docs/agent-cloud/ac09-implementation-report.md)를 참고하세요.

## Agent Cloud AC-02A에서 추가된 기반

- Next.js와 분리된 `Ari Agent Host` process와 protocol/schema version 협상을 추가했습니다.
- Agent Host RPC는 `127.0.0.1`에만 bind하고 32-byte 이상의 session token으로 인증합니다.
- SQLite WAL schema v1이 sole-writer scheduler lease/epoch, durable queue, state+outbox transaction과 idempotency key/payload hash를 저장합니다.
- 현재 Ari JSON v4 migration은 운영 데이터를 직접 건드리지 않고
  dry-run/checksum/commit/rollback을 수행할 수 있습니다. v3 source는 v4
  compatibility migration을 먼저 통과합니다.
- `/api/agent-host/health`와 `/api/health`는 token, DB 경로와 환경변수를 제외한 safe status만 제공합니다.
- 사용자 API Provider의 encrypted credential wizard, model discovery와 Web Gateway hot activation, immutable Chat/Work 직접 dispatch는 compatibility 경로로 구현되어 있습니다. Provider Controller와 credential 소유권을 별도 Agent Host로 완전히 이전하는 작업, 지속형 CLI/PTY 실행은 AC-02B 이후 정식 전환 범위입니다.

실행 계약은 [AC-02A 실행 규격](docs/agent-cloud/ac02a-execution-spec.md)을 참고하세요.

## 현재 MVP 구조

```text
브라우저
   │ HTTP JSON / polling
   ▼
Next.js Web Gateway
   ├─ UI와 Route Handler
   ├─ Main Agent 오케스트레이터
   ├─ 인프로세스 하위 Agent 스케줄러
   ├─ Provider Gateway와 비용 라우터
   └─ 기존 승인·대화·사용량 기록
          │
          ├─ 로컬 JSON 저장소 (ARI_DATA_DIR)
          └─ 서버 관리/연결 workspace (`ARI_WORKSPACE_ROOT` 또는 사용자 profile의 `.ari/workspaces`)

선택적 Ari Agent Host (별도 process)
   ├─ authenticated loopback RPC
   ├─ SQLite WAL sole writer
   └─ durable queue / lease / outbox / migration
```

AC-02A는 durable control plane을 먼저 분리한 strangler 단계입니다. 기존 Chat/Work 실행 경로는 아직 JSON/인프로세스 compatibility 경로이므로 Agent Host가 준비됐다는 사실만으로 LLM/CLI 작업이 재시작 후 자동 복구된다고 해석하면 안 됩니다. 실제 dispatch 전환은 후속 acceptance를 통과한 뒤 활성화합니다.

## 모델 공급자에 관한 중요한 사실

- ChatGPT Plus와 OpenAI API는 별도 상품이며 API 사용은 별도로 청구됩니다. [ChatGPT Plus 안내](https://help.openai.com/en/articles/6950777-what-is-chatgpt), [ChatGPT와 API의 별도 결제 안내](https://help.openai.com/en/articles/9039756-managing-billing-settings-on-chatgpt-web-and-platform)
- Codex는 지원되는 ChatGPT 플랜으로 로그인해 사용할 수 있지만, Ari에서는 범용 LLM API가 아니라 코드 작업에 특화된 선택적 Worker로 취급합니다. [ChatGPT 플랜으로 Codex 사용](https://help.openai.com/en/articles/11369540-using-codex-with-chatgpt)
- Google AI Pro의 Gemini 앱·Antigravity 혜택과 Gemini Developer API의 프로젝트·API 과금은 같은 것이 아닙니다. Ari에서 Gemini를 직접 호출하려면 별도의 Gemini API 키와 해당 프로젝트의 사용 한도가 필요합니다. [Google AI Pro 혜택](https://support.google.com/googleone/answer/14534406), [Gemini API 결제](https://ai.google.dev/gemini-api/docs/billing)
- ChatGPT나 Gemini 웹 세션의 쿠키를 재사용하거나 브라우저 자동화로 구독 사용량을 API처럼 우회하지 않습니다.

Main Agent 자체는 특정 회사 모델이 아닙니다. 애플리케이션 코드가 상태, 보안 정책, 승인과 재시도를 결정하고 사용량을 기록하며, Provider Gateway가 작업에 맞는 모델을 선택합니다. OpenAI API가 구성된 경우 기본 예시는 비용과 성능의 균형 모델이며, 단순 작업은 더 저렴한 모델이나 로컬 모델로, 복잡한 작업은 상위 모델로 승격할 수 있습니다. 현재 모델별 특성은 [OpenAI 모델 문서](https://developers.openai.com/api/docs/models)처럼 공급자의 공식 카탈로그를 기준으로 관리해야 합니다.

## 로컬 실행

### 요구 사항

- Node.js 20.9 이상
- npm
- Windows PowerShell 또는 동등한 셸
- 실제 모델을 사용할 경우 회전된 새 공급자 키

### 1. 환경 파일 준비

PowerShell에서 다음을 실행합니다.

```powershell
Copy-Item .env.example .env.local
```

`.env.local`에는 예시 값만 바꾸어 입력합니다. 대화, 이슈, 문서, 소스 코드에 한 번이라도 노출된 키는 재사용하지 마세요. 실제 URL이나 API 키를 README 또는 저장소에 기록하지 않습니다.

공급자 없이 UI만 확인하려면 다음 값을 유지합니다.

```dotenv
ARI_DEMO_MODE=true
```

로컬 LLM을 사용할 때는 운영자가 제공한 base URL, endpoint path, 새 키, 검증된 모델 ID를 입력하고 데모 모드를 끕니다.

```dotenv
ARI_DEMO_MODE=false
LOCAL_LLM_ENABLED=true
LOCAL_LLM_BASE_URL=<local-llm-base-url>
LOCAL_LLM_API_KEY=<newly-rotated-secret>
LOCAL_LLM_MODEL=<validated-model-id>
```

위 값은 형식을 보여주는 자리표시자이며 실제 값이 아닙니다.

테스트용으로 키를 디스크에 남기고 싶지 않다면 아래 스크립트를 사용합니다. 키는 실행 중인 PowerShell과 Ari 프로세스에만 존재하며 `.env.local`에는 쓰지 않습니다. 스크립트는 `/v1/models`에서 모델 ID를 확인한 뒤 선택한 모델로 Ari를 시작합니다.

```powershell
.\scripts\start-local-llm.ps1 -BaseUrl <approved-local-llm-url>
```

이 스크립트는 기존 Demo 개발 서버와 충돌하지 않도록 `http://127.0.0.1:3100`에서 시작합니다. 다른 포트가 필요하면 `-Port`를 지정합니다.

공급자는 Ari의 `설정 → 공급자 및 Agent → 모델 공급자`에서 사용자가 직접 등록합니다. API 공급자는 서버 PC의 Windows DPAPI `CurrentUser` 저장소에 인증정보를 set-only로 보관하고, CLI 공급자는 Ari 서버를 실행한 Windows 계정의 기존 CLI 로그인 상태를 사용합니다. 환경변수로 감지한 항목은 이전 버전 호환 seed일 뿐, 사용자 등록 공급자 목록으로 가장하지 않습니다.

Codex CLI는 Ari 서버 터미널에서 다음 두 명령이 성공하면 별도 API 키나 모델 환경변수 없이 등록할 수 있습니다.

```powershell
codex --version
codex login status
```

그 다음 `모델 공급자 추가 → Codex CLI → 설치·로그인 상태 확인`을 실행하고, 서버에서 조회한 모델과 추론 강도를 선택한 뒤 `공급자 등록`을 누릅니다. Windows에서는 Ari가 `codex.ps1`을 직접 실행하지 않고 검증된 `.exe` 또는 공식 npm `.cmd`의 package/bin entry를 `shell:false`로 실행합니다. 운영 시작은 Agent Host까지 함께 켜는 `npm run dev:agent-cloud`를 권장합니다.

현재 릴리스는 브라우저와 Ari Web Gateway가 같은 PC의 loopback 주소를 사용하는 단일 사용자 구성이며, 다른 장비의 브라우저 접속은 지원하지 않습니다. 원격 접속에는 TLS, 사용자·기기 인증, 세션, CSRF와 rate limit 경계가 먼저 필요합니다. CLI 설치·로그인과 DPAPI 인증정보는 항상 브라우저 장비가 아니라 Ari 서버 PC의 Windows 계정을 기준으로 합니다.

### 2. 설치 및 실행

```powershell
npm install
npm run dev
```

브라우저에서 `http://127.0.0.1:3000`을 엽니다. 운영 형태로 실행할 때도 기본 `start` 스크립트는 loopback 주소에만 바인딩합니다.

```powershell
npm run build
npm start
```

Agent Host와 Web Gateway, Codex Runtime, Coder용 로컬 Git worktree를 임시 RPC token으로 함께 실행하려면 Windows PowerShell에서 다음 명령을 사용합니다. token은 현재 launcher와 두 자식 process에만 존재하며 source나 `.env.local`에 기록하지 않습니다.

```powershell
npm run dev:agent-cloud
```

기본 주소는 Web `http://127.0.0.1:3100`, Agent Host `http://127.0.0.1:3210`입니다. Agent Host DB는 사용자 profile의 `%LOCALAPPDATA%\Ari\agent-host\ari-agent-host.db`에 생성됩니다. 이 명령은 원격 Forge 쓰기와 대화형 terminal은 켜지 않습니다. Web Gateway를 종료하면 launcher가 자신이 시작한 Host도 종료합니다. Host를 독립적으로 유지하는 Windows startup/service 등록은 후속 opt-in 운영 단계입니다.

Windows에서는 launcher가 실행되는 동안 별도 work-session guard가 시스템
절전을 막고 취소 가능한 shutdown/restart를 감시한다. launcher가 종료되면
guard도 bounded stop signal로 종료된다. Windows Update의 계획된 재부팅을
로그인 중에도 정책 수준에서 막으려면 **관리자 PowerShell**에서 한 번 실행한다.

```powershell
.\scripts\configure-windows-work-restart-policy.ps1
```

이 설정은 업데이트 설치를 중단하지 않고 로그인 중 자동 재부팅을 금지하며,
Active Hours를 07:00~01:00으로 설정한다. 사용자가 Windows 알림에서 직접
예약한 재시작은 우선할 수 있다. Ari를 종료한 뒤 Windows 기본 정책으로
돌리려면 관리자 PowerShell에서 다음을 실행한다.

```powershell
.\scripts\configure-windows-work-restart-policy.ps1 -RestoreDefault
```

Codex Runtime, terminal, Local Git과 Forge runtime을 모두 명시적으로
활성화하려면 다음 명령을 사용합니다.

```powershell
npm run dev:agent-cloud:full
```

Forge credential은 브라우저가 아니라 Agent Host에서만 해제됩니다. 현재
credential-isolated Git push transport는 비활성화되어 있으므로 Draft PR/MR의
source branch는 remote에 미리 존재해야 합니다. merge, deploy, delete는
지원하지 않습니다.

### 3. 검증 명령

현재 Web/설정/Project/대화/Workspace/Schedule과 선택형 실제 모델 호출을 직접
검증하려면 [공간융합연구소 팀장용 Ari 개인비서 수동 테스트 실행서](docs/agent-cloud/manual-test-runbook-ac10-s7.md)와
[직접 입력용 Excel 체크리스트](outputs/ari-spatial-lead-manual-test-20260806/Ari_%EA%B3%B5%EA%B0%84%EC%9C%B5%ED%95%A9%EC%97%B0%EA%B5%AC%EC%86%8C_%EA%B0%9C%EC%9D%B8%EB%B9%84%EC%84%9C_%EC%88%98%EB%8F%99%ED%85%8C%EC%8A%A4%ED%8A%B8.xlsx)를
따릅니다. 실제 Provider 예약 실행, hard-kill 복구와 closed-page 알림은 아직 이
수동 기준선의 완료 항목이 아닙니다.

```powershell
npm run check:fast
npm run check
npm run test:e2e:prepare
npm run test:e2e:fast -- tests/e2e/<scenario>.spec.ts
npm run test:e2e
```

`check:fast`는 개발 반복용 게이트입니다. secret scan, 증분 typecheck와 Agent Host
build, 캐시된 lint, 현재 Git 변경과 연관된 Vitest를 실행하고 단계별 시간을 JSON으로
출력합니다. 동일한 파일 내용으로 이미 성공한 연관 테스트는 콘텐츠 hash를 확인한 뒤
재사용하며 `npm run test:changed:force`로 강제 재실행할 수 있습니다. 이 성공 캐시는
로컬 개발 편의를 위한 것이며 CI에서는 사용하지 않습니다.

`check`는 최종 acceptance 게이트로 값 비노출 secret scan, 전체 typecheck, Agent Host
build, lint, 전체 unit test, production build와 Gateway restart를 계속 순서대로
실행합니다. `check:fast`는 이를 대체하지 않습니다.

빠른 E2E는 먼저 `test:e2e:prepare`로 현재 production build를 한 번 만들고 이후
`test:e2e:fast`에서 해당 build를 재사용합니다. source나 설정이 build보다 새로우면
fail closed하고 다시 prepare하라는 메시지를 표시합니다. `test:e2e:smoke`는 desktop
한 화면만 빠르게 확인합니다. 전체 E2E는 기존 `npm run test:e2e`로 Demo 모드,
loopback 주소와 운영 데이터가 아닌 임시 `ARI_DATA_DIR`에서 desktop·tablet·mobile
기준선을 검사합니다. 처음 실행할 때 browser binary가 없다면
`npx playwright install chromium`이 필요합니다.

### 4. 공급자 연결 진단과 복구 상태

- `GET /api/bootstrap`은 앱 시작 때 공급자를 호출하지 않습니다. 설정 상태와 마지막으로 저장된 진단 결과를 조합해 표시하며, 아직 명시적 진단을 실행하지 않은 공급자는 `degraded`로 표시합니다.
- 사용자가 UI의 진단 버튼을 누르면 `POST /api/providers/diagnostics`가 실제 연결을 점검하고 latency, 확인 시각과 비밀이 제거된 결과를 JSON 저장소에 갱신합니다. 요청 본문에 URL이나 키를 보내지 않습니다.
- 공급자 호출의 재시도 가능한 실패가 연속 3회 발생하면 회로 차단기가 60초 동안 열려 추가 호출을 빠르게 거절합니다. 정상 호출 또는 성공한 명시적 진단은 해당 공급자의 회로 상태를 초기화합니다.
- 앱 재시작 때 실행 중이던 Run과 Task는 `interrupted`로 정규화되고 `run.interrupted` 이벤트가 남습니다. 부작용의 중복 실행을 막기 위해 자동으로 다시 실행하지 않으며, 결과물을 검토한 뒤 새로 시도해야 합니다.
- 사용량 화면은 전체 요청 수, 입력·출력·전체 token, 예상 비용과 함께 공급자별 요청 수·전체 token·예상 비용을 표시합니다.

## 환경 변수

| 변수 | 역할 | 기본 보안 원칙 |
| --- | --- | --- |
| `ARI_DATA_DIR` | 프로젝트, 대화, Run, 이벤트, 사용량을 기록할 JSON 저장 위치 | 사용자 전용 권한을 적용하고 외부 동기화 폴더를 피합니다. |
| `ARI_DEFAULT_PROJECT_NAME` | 처음 생성할 로컬 프로젝트 이름 | 비밀을 넣지 않습니다. |
| `ARI_MAX_PARALLEL_AGENTS` | 인프로세스 동시 Agent 수 | 로컬 LLM 용량과 PC 자원을 넘지 않게 설정합니다. |
| `ARI_AGENT_HOST_URL` | Web Gateway가 접속할 Agent Host loopback origin | `http://127.0.0.1:<port>`만 허용합니다. |
| `ARI_AGENT_HOST_TOKEN` | Gateway와 Host 사이의 session RPC token | 32 bytes 이상이며 browser/DB/log에 기록하지 않습니다. |
| `ARI_AGENT_HOST_PORT` | Agent Host loopback port | LAN address bind에는 사용하지 않습니다. |
| `ARI_AGENT_HOST_DB` | SQLite WAL database 위치 | 사용자 전용 local disk에 두고 cloud sync를 피합니다. |
| `ARI_AGENT_HOST_TIMEOUT_MS` | Gateway RPC timeout | 무한 대기를 허용하지 않습니다. |
| `LOCAL_LLM_ENABLED` | 사내 로컬 LLM adapter 활성화 | 민감 데이터의 기본 경로입니다. |
| `LOCAL_LLM_BASE_URL` | 로컬 LLM base URL | 관리자 설정만 허용하고 TLS 검증을 끄지 않습니다. |
| `LOCAL_LLM_CHAT_PATH` | OpenAI-compatible chat endpoint path | 실제 서버 명세로 확인합니다. 추정하지 않습니다. |
| `LOCAL_LLM_MODELS_PATH` | 모델 조회 endpoint path | discovery 결과를 검증한 뒤 모델을 활성화합니다. |
| `LOCAL_LLM_API_KEY` | 로컬 LLM 인증 키 | 브라우저로 전달하거나 로그에 남기지 않습니다. |
| `LOCAL_LLM_MODEL` | 검증된 로컬 모델 ID | 도구 호출·JSON·스트리밍 capability를 먼저 시험합니다. |
| `LOCAL_LLM_TIMEOUT_MS` | 로컬 모델 요청 제한시간 | 무한 대기를 허용하지 않습니다. |
| `OPENAI_API_KEY` | 선택적 OpenAI 개발자 API 키 | ChatGPT Plus 구독과 별개입니다. |
| `OPENAI_MODEL` | OpenAI API 모델 ID | 가격과 capability를 versioned catalog로 관리합니다. |
| `GEMINI_API_KEY` | 선택적 Gemini Developer API 키 | Google AI Pro 구독과 별개입니다. |
| `GEMINI_MODEL` | Gemini API 모델 ID | 공식 모델 목록과 현재 프로젝트 quota를 확인합니다. |
| `CODEX_WORKER_ENABLED` | 환경변수 호환 Codex Worker seed 활성화 | 신규 연결은 Settings에서 등록하며, seed를 사용자 등록 항목으로 표시하지 않습니다. |
| `CODEX_EXECUTABLE` | 서버 운영자가 고정한 Codex 실행 파일 | 생략 시 서버 `PATH`의 공식 `codex.exe`/npm `codex.cmd`를 안전하게 탐색합니다. 브라우저 입력으로 받지 않습니다. |
| `CODEX_WORKER_MODEL` | 환경변수 호환 Codex 기본 모델 | Settings 등록 시에는 실제 CLI catalog에서 모델과 추론 강도를 선택합니다. |
| `CODEX_WORKSPACE_ROOT` | Codex가 접근할 workspace 루트 | 항상 허용된 루트 내부인지 정규화해 검사합니다. |
| `ARI_DEMO_MODE` | 실제 공급자 없이 UI용 응답 사용 | 실제 업무 결과로 오인하지 않게 표시합니다. |

## 데이터와 결과물

- JSON 상태는 `ARI_DATA_DIR` 아래에 저장됩니다.
- AC-02A Host control state는 `ARI_AGENT_HOST_DB`의 SQLite WAL에 저장됩니다. 아직 기존 JSON metadata의 source of truth를 대체하지 않습니다.
- Work 결과물과 임시 작업 공간은 `storage/workspaces` 아래에 둡니다.
- 두 위치 모두 현재는 로컬 파일시스템이며 자동 암호화, 다중 사용자 격리, 원격 백업을 제공하지 않습니다.
- 민감한 원문을 사용량·오류 로그에 복제하지 않습니다.
- 디렉터리를 삭제하거나 이동하기 전에는 필요한 결과물을 별도로 백업합니다.

## 보안 우선 원칙

1. 이미 메시지, 로그, 코드 또는 문서에 입력한 키는 노출된 것으로 간주해 즉시 폐기하고 새 키로 교체합니다.
2. 민감·제한 데이터는 local-only입니다. 로컬 공급자가 실패해도 클라우드 모델로 자동 fallback하지 않습니다.
3. API 키는 서버 프로세스만 읽습니다. 브라우저 번들, 응답, SSE 이벤트에 키를 포함하지 않습니다.
4. MVP에는 강한 실행 샌드박스가 없습니다. 신뢰하지 않는 명령과 저장소를 실행하지 말고, 파괴적·외부 부작용 작업은 반드시 사용자 승인을 받습니다.
5. 현재 서버는 로컬 loopback에서만 사용합니다. 인증·TLS 종료·다중 사용자 격리가 준비되기 전에는 LAN이나 인터넷에 공개하지 않습니다.
6. OpenAI와 Gemini adapter는 각각 공식 API origin에 고정됩니다. 사내·로컬 endpoint는 HTTPS만 허용하고, HTTP 예외는 loopback뿐이며 공급자 요청의 redirect는 거부합니다.
7. 공급자 오류와 서버 오류는 중앙 redaction을 거쳐 표시·저장합니다. Codex 자식 프로세스에는 전체 서버 환경이 아니라 운영체제 실행에 필요한 allowlist 환경 변수만 전달합니다.

키 관리, 데이터 분류, 공급자별 보존 정책과 사고 대응은 [보안 문서](docs/security.md)를 먼저 읽으세요.

## 문서

- [아키텍처](docs/architecture.md): Main Agent, Chat/Work, Provider Gateway, JSON 저장소와 전환 경계
- [보안](docs/security.md): 키 회전, local-only 정책, 도구 실행, 현재 MVP 제한
- [ChatGPT Web 기능 동등성 감사](docs/chatgpt-parity-audit.md): 현재 ChatGPT Chat/Work 화면·설정과 Ari의 기능 격차
- [로드맵](docs/roadmap.md): UI 동등성부터 Project 지식, Work 산출물, Scheduled, 샌드박스와 선택적 확장까지의 순서
- [Terra Phase 1 구현 인수인계](docs/implementation/terra-phase-1/README.md): Terra 실행 범위, 작업 분해, 완료 기준과 보고 형식

## 현재 MVP의 의도적 제한

- 단일 사용자, 단일 PC, loopback 전용 Web Gateway/Agent Host
- 기존 metadata는 로컬 JSON source of truth; SQLite는 AC-02A durable control state와 migration shadow
- durable queue/lease/outbox는 구현됐지만 실제 Provider/CLI dispatch는 아직 인프로세스 compatibility 경로
- 프로세스 재시작 중 실행 중이던 작업은 `interrupted` 처리되며 자동 재개하지 않음
- host와 분리된 컨테이너/VM 샌드박스 없음
- 구독형 웹 UI를 범용 API로 사용하지 않음
- 모델 품질과 capability는 배포 환경에서 별도 평가가 필요함
- 현재 비용은 호출별 추정치와 누적 표시만 제공하며, 전역·프로젝트·Thread·Run 누적 예산의 hard stop은 아직 없음

이 제한은 숨겨진 기술 부채가 아니라 검증 가능한 MVP를 위한 경계입니다. 저장소, dispatcher, executor 인터페이스를 유지해 다음 단계에서 구현체만 교체하는 것이 원칙입니다.

## 공식 참고 자료

- [OpenAI API 키 안전 수칙](https://help.openai.com/en/articles/5112595-best-practices-for-api-key-safety)
- [OpenAI API 데이터 제어와 보존](https://platform.openai.com/docs/models/default-usage-policies-by-endpoint)
- [Gemini API 결제](https://ai.google.dev/gemini-api/docs/billing)
- [Gemini API 가격과 데이터 사용 구분](https://ai.google.dev/gemini-api/docs/pricing)
- [Gemini의 OpenAI 호환 API](https://ai.google.dev/gemini-api/docs/openai)
