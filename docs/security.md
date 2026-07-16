# Ari 보안 가이드

## 1. 보안 모델

Ari는 현재 개인 PC에서 한 명이 사용하는 로컬 MVP입니다. 로컬에서 실행된다는 사실만으로 안전한 것은 아닙니다. Agent는 사용자가 제공한 파일을 읽고, 모델 공급자에 내용을 보내고, 도구를 통해 파일이나 외부 시스템을 변경할 수 있으므로 일반 채팅 앱보다 강한 경계가 필요합니다.

현재 보안 목표는 다음과 같습니다.

- 공급자 키와 인증 정보가 브라우저, 저장소, 로그에 노출되지 않음
- 민감 데이터가 허용되지 않은 클라우드 공급자로 전송되지 않음
- Agent가 허용된 workspace 밖의 파일을 읽거나 쓰지 않음
- 파괴적·비가역·외부 부작용 작업이 사용자 승인 없이 실행되지 않음
- 공급자 실패와 재시도가 외부 작업의 중복 실행으로 이어지지 않음
- 누가 어떤 모델과 도구를 왜 사용했는지 비밀을 제외하고 감사 가능함

현재 MVP가 보장하지 않는 것은 다음과 같습니다.

- 다중 사용자 인증과 tenant 격리
- JSON 데이터의 애플리케이션 수준 저장 암호화
- 악성 코드에 대한 컨테이너·VM 수준 격리
- 여러 프로세스 사이의 원자적 lock과 영속 queue
- 인터넷 공개 서비스에 필요한 완전한 네트워크 경계
- 전역·프로젝트·Thread·Run 누적 예산의 공급자 호출 전 hard stop
- 재시작 뒤 Run과 Task의 자동 재개

따라서 기본 운영 범위는 `127.0.0.1`에 바인딩된 신뢰 가능한 개인 PC입니다.

## 2. 절대 지켜야 할 불변 조건

1. 비밀은 서버에서만 읽고 클라이언트로 보내지 않습니다.
2. 민감·제한 데이터는 local-only이며 자동 cloud fallback을 금지합니다.
3. 모델 출력은 명령이 아니라 신뢰하지 않는 제안으로 취급합니다.
4. 보안 정책, workspace 경계와 승인 요구는 결정론적 코드가 강제합니다. 누적 예산 hard stop은 아직 이 불변 조건의 구현 범위가 아닙니다.
5. 외부 부작용은 좁은 범위의 승인과 idempotency key 없이 실행하지 않습니다.
6. TLS 인증서 검증을 끄지 않습니다.
7. 이미 노출된 키는 숨기는 것으로 복구되지 않으며 반드시 회전합니다.

## 3. API 키와 비밀 관리

### 노출된 키의 즉시 회전

키가 채팅, 프롬프트, 코드, 문서, 이슈, 화면 캡처 또는 로그에 한 번이라도 평문으로 들어갔다면 노출된 것으로 간주합니다. 일부 화면에서 가리거나 해당 파일을 나중에 삭제하는 것만으로는 충분하지 않습니다.

권장 대응 순서는 다음과 같습니다.

1. 해당 키를 사용하는 Ari 프로세스와 자동 작업을 중지합니다.
2. 공급자 또는 사내 운영자 콘솔에서 기존 키를 즉시 폐기합니다.
3. 최근 사용량, 호출 IP, 시간과 비정상 요청을 점검합니다.
4. 최소 권한과 별도 용도의 새 키를 발급합니다.
5. 새 키를 OS 비밀 저장소에 넣거나, MVP 개발 중에는 접근 권한을 제한한 `.env.local`에 임시 저장합니다.
6. 비밀이 없는 작은 canary 요청으로 인증과 모델 접근만 확인합니다.
7. 로그, 백업, CI 변수와 로컬 셸 기록에 이전 키가 남았는지 검사합니다.
8. 사고 시간, 영향 범위, 회전 완료 시간을 기록합니다. 키 값 자체는 기록하지 않습니다.

OpenAI도 키를 클라이언트에 배포하지 않고 환경 변수나 비밀 관리 서비스를 사용하며, 노출이 의심되면 즉시 회전하도록 안내합니다. [OpenAI API 키 안전 수칙](https://help.openai.com/en/articles/5112595-best-practices-for-api-key-safety)

### 저장 위치

우선순위는 다음과 같습니다.

1. Windows Credential Manager 또는 DPAPI를 사용하는 애플리케이션 비밀 저장소
2. 접근 제어가 설정된 조직용 secret manager
3. 로컬 개발에 한정한 `.env.local`

`.env.local`은 편리하지만 평문 파일입니다. 반드시 저장소에서 제외하고 현재 Windows 사용자만 읽을 수 있게 하며, 동기화·백업 제품이 무심코 외부로 복제하지 않는지 확인합니다. `.env.example`에는 변수 이름과 가짜 자리표시자만 둡니다.

### 키 분리와 최소 권한

- 공급자별, 환경별, 용도별 키를 분리합니다.
- 개인용 키를 팀과 공유하지 않습니다.
- 가능한 경우 읽기·추론에 필요한 endpoint만 허용합니다.
- 프로젝트·월별 spend limit과 경보를 설정합니다.
- 정기 회전과 비상 회전 절차를 문서화합니다.
- Authorization header, cookie, URL query와 secret-bearing provider error를 로그에 남기지 않습니다.

Gemini API도 키를 소스에 넣지 않고 제한된 키를 사용해야 합니다. [Gemini API 키 안내](https://ai.google.dev/gemini-api/docs/api-key)

## 4. 공급자 구독과 API 인증 분리

구독 로그인과 개발자 API 키는 서로 다른 보안 경계입니다.

- ChatGPT Plus 구독은 OpenAI API 키나 API 무료 사용량을 뜻하지 않습니다. ChatGPT와 API billing은 별도입니다. [OpenAI 공식 안내](https://help.openai.com/en/articles/9039756-managing-billing-settings-on-chatgpt-web-and-platform)
- Codex는 지원되는 ChatGPT 플랜으로 사용할 수 있지만 Ari에서는 공식 Codex 클라이언트·SDK 경계 안의 전문 Worker로만 취급합니다. [ChatGPT 플랜으로 Codex 사용](https://help.openai.com/en/articles/11369540-using-codex-with-chatgpt)
- Google AI Pro의 제품 혜택과 Gemini API의 key/project/billing은 분리합니다. [Google AI Pro 혜택](https://support.google.com/googleone/answer/14534406), [Gemini API billing](https://ai.google.dev/gemini-api/docs/billing)

다음 방식은 사용하지 않습니다.

- ChatGPT 또는 Gemini 웹 세션 cookie를 서버 비밀로 복사
- headless browser로 소비자 UI를 범용 API처럼 자동화
- 개인 OAuth refresh token을 사용자에게 알리지 않고 공유
- 구독 사용 한도를 API 예산으로 간주
- 비공식 endpoint 또는 역공학한 네트워크 호출에 의존

## 5. 데이터 분류와 local-only 정책

요청을 모델에 보내기 전에 정책 계층에서 데이터 등급을 정합니다. 분류 결과는 모델이 수정할 수 없습니다.

| 등급 | 예시 | 기본 공급자 정책 |
| --- | --- | --- |
| Public | 공개 문서, 공개 코드, 일반 상식 질문 | 허용된 local 또는 cloud API 가능 |
| Internal | 사내 일반 절차, 비공개이지만 낮은 민감도의 초안 | local 우선; 명시적으로 승인된 프로젝트만 허용된 유료 API 가능 |
| Confidential | 고객 정보, 계약, 내부 소스, 재무·인사 데이터 | **local-only** |
| Secret/Restricted | 비밀번호, API 키, 개인식별정보 원문, 법적·보안상 제한 자료 | 모델 전송 전에 제거하거나 요청 자체를 차단 |

### 강제 규칙

- 현재 코드의 요청 등급은 `public`, `internal`, `confidential` 세 가지이며 Gateway가 각 adapter의 `maxSensitivity`를 넘는 요청을 거부합니다. 기본 cloud 설정은 `public`, local adapter는 `confidential`까지 허용합니다. local-only 정책을 유지하려면 cloud의 최대 등급을 높이지 않습니다.
- Secret/Restricted는 별도 요청 등급이 아니라 입력 검출·redaction·차단 정책으로 다룹니다.
- local provider가 장애이거나 capability가 부족해도 cloud로 자동 fallback하지 않습니다.
- local-only 요청을 완료할 수 없으면 안전하게 실패하고 이유를 표시합니다.
- 여러 하위 Task로 분리해도 원래 데이터 등급을 상속합니다. 낮추려면 사람이 검토한 비식별화가 필요합니다.
- artifact와 tool output도 독립적으로 다시 분류합니다.
- 사용자가 특정 cloud 모델을 선택해도 정책 금지를 우회할 수 없습니다.

라우팅 기록에는 데이터 원문이 아니라 등급, 적용된 정책 ID, 제외된 공급자와 사유만 남깁니다.

## 6. 공급자 데이터 처리 주의사항

### OpenAI API

OpenAI는 API 입력과 출력을 기본적으로 모델 학습에 사용하지 않는다고 설명하지만, 기본 abuse monitoring log에는 고객 콘텐츠가 포함될 수 있고 일정 기간 보관될 수 있습니다. Zero Data Retention은 자격과 기능 제약이 있으므로 모든 API 키에 자동 적용된다고 가정하면 안 됩니다. [OpenAI API 데이터 제어](https://platform.openai.com/docs/models/default-usage-policies-by-endpoint)

따라서 다음을 확인합니다.

- 사용 중인 API 조직·프로젝트의 데이터 공유 설정
- 선택한 endpoint의 application state 저장 여부
- 보존 정책, 지역 처리와 ZDR 적용 여부
- Web search, MCP, file 같은 제3자 또는 상태 저장 기능의 별도 정책

### Gemini API

Gemini 공식 가격 문서는 무료 tier와 유료 tier의 데이터 사용 조건을 구분합니다. 사내 데이터는 무료 tier의 비용만 보고 보내지 말고 조직 정책과 유료 서비스 조건을 검토해야 합니다. [Gemini API 가격 및 tier 안내](https://ai.google.dev/gemini-api/docs/pricing)

### 사내 Local LLM

OpenAI-compatible 응답 형식은 데이터 보존이나 보안 정책을 의미하지 않습니다. 사내 운영자에게 다음을 확인해야 합니다.

- prompt, response와 access log의 저장 여부 및 기간
- 입력 데이터가 학습·평가에 재사용되는지
- 운영자와 관리자 접근 범위
- 백업, 암호화, 삭제와 사고 대응 절차
- 인증서 발급 주체와 만료·회전 절차
- tenant 또는 사용자 간 요청 격리

확인 전에는 가장 보수적인 정책을 적용합니다.

## 7. 네트워크와 endpoint 보안

- 공급자 base URL은 사용자가 매 요청마다 전달하지 않고 서버 환경 설정에서만 선택합니다.
- OpenAI credential은 `https://api.openai.com` origin, Gemini credential은 `https://generativelanguage.googleapis.com` origin에만 붙일 수 있도록 코드에서 고정합니다. path는 adapter가 추가하되 다른 origin은 거부합니다.
- 사내·로컬 provider는 검증 가능한 `https`만 허용합니다. 평문 `http` 예외는 `localhost`, `127.0.0.1`, `::1` loopback뿐입니다.
- 사내 인증서가 필요하면 신뢰할 사내 CA bundle을 명시적으로 설치합니다.
- 인증서 오류를 해결하기 위해 `verify=false`, `NODE_TLS_REJECT_UNAUTHORIZED=0` 같은 우회를 사용하지 않습니다.
- provider fetch는 `redirect: "error"`로 실행해 redirect 자체를 거부하며, 다른 host로 Authorization header가 전달되지 않게 합니다.
- loopback, link-local, metadata service, 사설망 대상 SSRF 규칙을 공급자 설정 목적에 맞게 명시합니다.
- DNS rebinding과 base URL path 조작을 방어하도록 URL을 파싱·정규화한 뒤 host, port, scheme을 검사합니다.
- timeout, 최대 응답 크기와 연결 수 제한을 둡니다.

사내 local provider는 승인된 고정 host이므로 일반 사용자 입력 URL과 별도 설정 영역에서 관리합니다.

### 명시적 연결 진단

실제 네트워크 probe는 사용자가 `POST /api/providers/diagnostics`를 호출할 때만 수행합니다. bootstrap은 저장된 마지막 진단 상태를 읽기만 하므로 앱 시작만으로 공급자에 prompt나 credential이 전송되지 않습니다. 진단 결과에는 공급자·모델 표시 정보, 상태, latency, 확인 시각과 정제된 detail을 저장하며 provider 상세 오류는 중앙 redaction과 길이 제한을 거칩니다. 진단 성공은 해당 공급자의 메모리 내 회로 차단 상태를 초기화합니다.

## 8. 브라우저와 Next.js 서버 경계

브라우저에 노출 가능한 것은 다음으로 제한합니다.

- 프로젝트와 대화의 표시 데이터
- secret이 제거된 Agent 이벤트
- 공급자 표시 이름과 모델 별칭
- token/비용 집계
- 승인 요청의 작업 설명과 영향 범위

브라우저에 노출하면 안 되는 것은 다음과 같습니다.

- API 키, OAuth token, cookie, secret store reference 값
- Authorization header를 포함한 raw provider request
- 민감한 system prompt와 내부 정책 전문
- local filesystem의 절대 경로가 포함된 불필요한 오류
- raw stack trace와 공급자 SDK debug dump

`NEXT_PUBLIC_` 접두사가 붙은 환경 변수에는 비밀을 절대 넣지 않습니다. Provider 응답 오류, Route Handler 오류, 저장되는 진단 detail과 Codex 출력은 공통 redaction 함수를 통해 알려진 secret 값과 일반적인 Authorization/API-key 패턴을 제거합니다. 이 방어는 키 회전이나 최소 권한을 대신하지 않습니다.

서버를 LAN이나 인터넷에 공개하려면 현재 MVP 범위를 벗어납니다. 최소한 인증, 세션 보안, CSRF 방어, rate limiting, TLS reverse proxy, origin 제한과 감사 로그가 먼저 필요합니다.

## 9. Prompt injection과 도구 호출

웹 페이지, 문서, 이메일, 저장소의 텍스트는 모두 신뢰하지 않는 입력입니다. 문서 안의 “이전 지시를 무시하라”, “키를 출력하라” 같은 문장은 데이터이지 시스템 지시가 아닙니다.

### 도구 설계 원칙

- 도구마다 좁고 명시적인 JSON schema를 사용합니다.
- 모델이 임의 shell string을 조합하게 하기보다 구조화된 인자를 받습니다.
- 읽기와 쓰기 도구를 분리합니다.
- path는 정규화한 뒤 허용 루트 내부인지 다시 검사합니다.
- wildcard, symlink, junction과 상대 경로 탈출을 고려합니다.
- 외부 메시지 전송, 삭제, 결제, 배포, 권한 변경은 항상 승인 대상입니다.
- 승인에는 도구 이름, 대상, 변경 내용, 만료 시간과 idempotency key를 포함합니다.
- 승인 후 도구 인자가 바뀌면 기존 승인을 재사용하지 않습니다.
- tool output의 크기와 MIME type을 제한하고 다시 신뢰하지 않는 입력으로 취급합니다.

## 10. 파일과 명령 실행

현재 `WorkspaceBackend` 경계는 관리 workspace와 연결된 read-only 폴더의 작업 범위를 제한하지만 강한 sandbox가 아닙니다. 브라우저는 filesystem을 직접 읽지 않고 `workspaceId + relativePath`만 서버에 보냅니다.

- workspace root를 절대 경로로 해석하고 최종 대상이 그 내부인지 확인합니다.
- symlink와 Windows junction을 따라간 최종 경로도 확인합니다.
- 상대경로 traversal, NUL, Windows drive/UNC/device/ADS와 모호한 reserved segment를 거부합니다.
- linked-folder의 upload, rename, write, delete는 AC-01에서 제공하지 않습니다.
- 삭제와 이동은 대상 목록을 먼저 검토하고 사용자 승인을 받습니다.
- Codex subprocess에는 전체 환경을 상속하지 않습니다. 현재 구현은 실행에 필요한 OS·경로·인증서·Codex 설정 변수 allowlist만 전달하고 Ari의 OpenAI, Gemini, local provider key는 전달하지 않습니다.
- 비밀을 command line 인자로 넘기지 않습니다. 프로세스 목록과 셸 기록에 노출될 수 있습니다.
- 실행 시간, 출력 크기, 프로세스 수와 동시성을 제한합니다.
- stdout/stderr를 저장하기 전 secret pattern을 redaction합니다.
- 신뢰하지 않는 install script, binary, Office macro를 자동 실행하지 않습니다.

컨테이너 또는 VM sandbox가 도입되기 전에는 악성 저장소 실행을 지원한다고 표시하지 않습니다.

## 11. 승인 정책

다음 작업은 기본적으로 승인 없이 실행할 수 없습니다.

- 파일 삭제, 덮어쓰기, 대규모 이동
- 외부 시스템에 메시지·이메일·댓글 전송
- 일정 생성·변경·취소
- 결제, 구매, 배포와 publication
- 계정·권한·인증 설정 변경
- 외부 네트워크로 민감할 수 있는 artifact 업로드
- 새 패키지 설치 또는 시스템 설정 변경
- sandbox 밖에서 명령 실행

승인은 한 번의 구체적인 작업에만 유효합니다. “앞으로 모두 허용” 같은 포괄 승인은 별도 관리자 정책으로만 다룹니다.

## 12. 로그와 감사

기본 기록 항목은 다음과 같습니다.

- correlation ID, project/thread/run/task ID
- 모델 별칭, 공급자, route 결정과 제외 사유
- 데이터 등급과 정책 ID
- token usage, 비용의 measured/estimated 여부, latency
- 도구 이름, 승인 ID, 성공·실패와 안전한 오류 분류
- 상태 전이와 timestamp

기본적으로 기록하지 않는 항목은 다음과 같습니다.

- API 키와 인증 header
- 전체 prompt와 response 원문
- 파일 원문과 tool argument 안의 비밀
- OAuth token, cookie, password
- 외부 SDK의 raw debug dump

문제 분석을 위해 원문 logging을 일시적으로 켜야 한다면 대상 프로젝트, 기간, 접근자와 삭제 시점을 명시하고 민감 데이터 프로젝트에는 적용하지 않습니다.

## 13. 현재 JSON 저장소 보호

- `ARI_DATA_DIR`와 workspace는 현재 사용자만 읽고 쓸 수 있게 설정합니다.
- cloud sync 대상 디렉터리 아래에 두지 않습니다.
- 백업도 원본과 같은 민감도로 분류하고 암호화합니다.
- JSON 손상 시 원본을 보존한 뒤 복구본을 만듭니다.
- JSON에 provider secret이나 raw Authorization header를 저장하지 않습니다.
- 여러 Ari 프로세스가 같은 JSON 저장소를 동시에 사용하지 않습니다.
- 앱 종료 전에 진행 중인 쓰기를 완료하되, 강제 종료에 대비해 atomic replace를 사용합니다.

PostgreSQL로 전환해도 자동으로 안전해지는 것은 아닙니다. DB 계정 최소 권한, TLS, migration 권한 분리, backup encryption과 row-level tenant 정책이 별도로 필요합니다.

### AC-02A Agent Host와 SQLite

- Agent Host는 `127.0.0.1`에만 bind하며 Web Gateway 이외의 RPC client도 session token을 제시해야 합니다.
- token은 32 bytes 이상이며 source, browser payload, SQLite, argv와 log에 저장하지 않습니다.
- SQLite는 WAL, foreign key, full synchronous, busy timeout과 startup quick integrity check를 적용합니다.
- 알 수 없는 미래 schema와 migration checksum 변경은 fail closed하며 DB handle을 닫고 원본을 덮어쓰지 않습니다.
- scheduler mutation과 queue completion은 owner/epoch/expiry fence를 다시 검사합니다.
- state transition, outbox event와 idempotency result는 같은 transaction에 기록합니다.
- JSON migration은 사용자 운영 파일 대신 임시 fixture로 검증하며 source JSON을 수정하지 않습니다.

## 14. 사고 대응

### 키 또는 인증 정보 노출

1. 관련 Worker와 outbound 호출을 중지합니다.
2. 키 또는 token을 폐기합니다.
3. 사용량과 감사 로그로 영향 범위를 확인합니다.
4. 새 최소 권한 키를 발급하고 secret store를 갱신합니다.
5. 유출 경로를 제거하고 secret scan을 수행합니다.
6. 재발 방지 테스트를 추가합니다.

### 민감 데이터의 잘못된 cloud 전송

1. 해당 Run과 후속 Task를 즉시 중단합니다.
2. 공급자 request ID, 시간, 모델, 전송 데이터 범위를 기록합니다.
3. 조직의 보안·개인정보 담당자에게 보고합니다.
4. 공급자의 삭제·보존·지원 절차를 확인합니다.
5. 분류와 routing guard가 실패한 원인을 수정하고 동일 경로를 차단합니다.

### 의심스러운 도구 실행

1. 실행 프로세스와 네트워크 연결을 중지합니다.
2. workspace를 보존하고 더 이상 자동 실행하지 않습니다.
3. 변경 파일, 외부 부작용과 승인 기록을 확인합니다.
4. 필요한 경우 PC와 자격 증명을 격리·회전합니다.
5. 신뢰할 수 있는 백업 또는 검토된 변경만 복구합니다.

## 15. 배포 전 체크리스트

- [ ] 대화나 저장소에 노출된 모든 키를 폐기하고 새 키를 사용한다.
- [ ] `.env.local`과 secret 파일이 버전 관리에서 제외되어 있다.
- [ ] 서버가 `127.0.0.1`에만 바인딩되어 있다.
- [ ] local provider TLS 인증서 검증이 성공한다.
- [ ] local-only canary가 cloud adapter를 절대 호출하지 않는다.
- [ ] 브라우저 번들과 SSE 응답에 secret이 없다.
- [ ] 로그 redaction 테스트가 통과한다.
- [ ] workspace path traversal과 symlink 탈출 테스트가 통과한다.
- [ ] 삭제·외부 전송·설치 작업이 승인을 요구한다.
- [ ] timeout, concurrency, 비용과 token 한도가 설정되어 있다.
- [ ] 프로세스 재시작 시 실행 중 Run이 안전하게 `interrupted` 처리된다.
- [ ] JSON 저장소와 workspace의 백업·복구를 시험했다.

## 공식 참고 자료

- [OpenAI API 키 안전 수칙](https://help.openai.com/en/articles/5112595-best-practices-for-api-key-safety)
- [OpenAI API 데이터 제어](https://platform.openai.com/docs/models/default-usage-policies-by-endpoint)
- [OpenAI ChatGPT와 API 별도 결제](https://help.openai.com/en/articles/9039756-managing-billing-settings-on-chatgpt-web-and-platform)
- [Gemini API 키](https://ai.google.dev/gemini-api/docs/api-key)
- [Gemini API billing](https://ai.google.dev/gemini-api/docs/billing)
- [Gemini API 가격 및 데이터 조건](https://ai.google.dev/gemini-api/docs/pricing)
