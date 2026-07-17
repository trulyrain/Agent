# Provider / Agent Settings 실행 명세

## 목표

Settings의 기존 Registry 개발자 폼을 사용자용 연결 관리 화면으로 교체한다. API 공급자와 서버 CLI는 하나의 "모델 공급자" 목록에서 보이되, 서버 계약에서는 `ProviderConnection`과 `RuntimeProfile`로 분리한다. Agent는 등록된 연결의 모델을 수동 고정하거나 자동 정책 라우팅을 선택한다.

## 연결 타입과 인증

| 사용자 타입 | 내부 객체 | 등록 입력 | 인증/검증 |
| --- | --- | --- | --- |
| OpenAI-compatible | ProviderConnection | 이름, Base URL, API key 선택 입력, 모델 | encrypted secret + `/models` probe |
| OpenAI API | ProviderConnection | 이름, API key, 모델 | 고정 origin + encrypted secret + probe |
| Gemini API | ProviderConnection | 이름, API key, 모델 | 고정 origin + encrypted secret + probe |
| Anthropic API | ProviderConnection | 이름, API key, 모델 | 고정 origin + encrypted secret + probe |
| Codex CLI | RuntimeProfile | 이름, 실행 명령 reference, 모델 | 서버 설치·로그인 probe; credential 복제 금지 |
| Gemini CLI | RuntimeProfile | 이름, 실행 명령 reference, 모델 | 서버 설치·로그인 probe; credential 복제 금지 |
| Claude Code CLI | RuntimeProfile | 이름, 실행 명령 reference, 모델 | 서버 설치·로그인 probe; credential 복제 금지 |
| Antigravity CLI | RuntimeProfile | 이름, 실행 명령 reference, 모델 | 서버 설치·로그인 probe; credential 복제 금지 |

환경변수에서 발견된 기존 항목은 읽기 전용 호환 연결이다. Settings의 `등록된 공급자`에는 `managedBy=user`인 현재 항목만 표시하며, 호환 seed를 사용자가 인증해 등록한 연결처럼 노출하지 않는다.

## Orca 점검 결과와 Ari 적용 원칙

Orca Settings는 많은 Agent CLI를 compile-time adapter로 다루며, 각 항목에서 설치 감지, 로그인 상태, 실행 명령·인자·환경, 권한과 문서 링크를 구분한다. 이것은 통합 Provider API registry보다 **로컬 CLI runtime manager**에 가깝다. Ari는 다음 원칙을 차용하되 Desktop 동작을 그대로 복제하지 않는다.

- 연결 행은 `설치`, `인증`, `model catalog`, `실제 dispatch`를 각각 표시한다. 단순히 실행 파일을 찾았다고 준비 완료로 표시하지 않는다.
- 공급자 추가는 API와 CLI Runtime을 먼저 나누고, 타입을 선택한 뒤에만 해당 타입의 입력과 안내를 보여준다.
- 모델과 추론 강도는 서버가 인증된 연결에서 발견한 이후에 선택한다. provider metadata가 없는 값을 UI가 만들어내지 않는다.
- Agent는 Provider/Runtime과 분리된 versioned 정책이다. 역할, 자동/수동 모델 선택, fallback, 권한, workspace와 실행 한도를 저장한다.
- 목록은 상태를 색 점에만 의존하지 않고 텍스트 badge로 함께 표현한다. 한 화면에는 하나의 주 작업만 강조하고 고급 항목은 점진적으로 공개한다.

Orca가 지원하는 CLI 수를 그대로 Ari의 지원 수로 광고하지 않는다. 현재 Ari의 server-owned manifest와 실제 adapter가 있는 타입만 선택 가능하게 표시하며, 임의 command/plugin은 실행하지 않는다. 추가 adapter는 아래 Host 설치 계약을 충족한 뒤 manifest registry에 편입한다.

## Web에서의 인증·패키지 설치 계약

Ari의 브라우저와 Agent Host는 같은 장치에 있더라도 보안 주체와 수명이 다르다. 따라서 브라우저가 shell command, OAuth token, CLI cookie를 직접 보관하거나 임의 패키지를 설치하지 않는다.

현재 배포 기준은 **Ari Web Gateway와 브라우저가 동일 PC의 loopback origin을 사용하는 단일 사용자 구성**이다. 다른 장비의 브라우저 접속은 사용자 인증, TLS, trusted proxy, CSRF 방어와 기기 해지가 준비되지 않았으므로 지원하지 않는다. CLI 설치·로그인과 DPAPI credential은 브라우저 장비가 아니라 Ari Web Gateway를 실행한 서버 PC의 Windows 사용자 계정을 기준으로 한다.

### 현재 범위

1. API 연결은 브라우저의 set-only 입력을 loopback same-origin prepare endpoint로 한 번 전달한다.
2. 서버는 연결과 catalog를 먼저 확인하고, 성공한 credential만 Windows DPAPI CurrentUser 저장소의 15분 제한 setup으로 이동한다. 브라우저에는 opaque setup token만 반환한다.
3. commit은 setup을 다시 검증한 뒤 Provider metadata와 선택 모델을 하나의 Registry mutation으로 반영한다. 실패 시 새 secret을 제거하고 성공 뒤에만 교체 전 secret을 폐기한다.
4. CLI 연결은 서버에서 version, login status와 비대화형 catalog를 진단하고 Runtime과 모델을 하나의 Registry mutation으로 저장한다.
5. 설치나 로그인이 필요하면 타입 manifest의 공식 문서와 검토 가능한 명령을 보여주고 복사만 제공한다. 자동 실행이나 성공한 척하는 상태 전이는 없다.
6. 사용자가 서버 터미널에서 완료한 뒤 `상태 확인`을 다시 실행한다.

### Agent Host 확장 단계

향후 Web 안에서 설치와 로그인을 끝내려면 브라우저 shell 대신 다음 Host job을 도입한다.

```text
created -> awaiting-approval -> installing/authenticating -> waiting-user
        -> discovering -> ready | failed | cancelled | expired
```

- 설치 요청은 브라우저가 보낸 command 문자열이 아니라 서버가 소유한 `adapterManifestId + version`만 받는다.
- manifest는 publisher, 지원 OS/architecture, 공식 package source, checksum/signature, install/update/remove recipe, probe와 필요 capability를 포함한다.
- 설치·업데이트·제거는 별도 승인과 redacted log를 가진 durable Agent Host job으로 실행한다.
- OAuth/device flow는 Host가 시작하고 브라우저에는 verification URL, user code와 만료 시각만 표시한다. credential exchange와 저장은 Host가 소유한다.
- interactive PTY가 필요한 로그인은 AC-03의 제한된 terminal session으로 제공하고, session 종료 뒤 token/cookie를 Ari Registry로 복제하지 않는다.
- 상태는 `not-installed`, `installed`, `login-required`, `catalog-unavailable`, `ready`, `dispatch-unsupported`를 구분하고 재시작 뒤에도 job 이력을 복구한다.

## 화면 흐름

1. `모델 공급자` 탭은 사용자가 등록한 영속 연결만 하나의 목록에 표시한다. 환경 호환 seed는 별도 `감지됨` 목록으로 노출하지 않는다.
2. `공급자 추가`는 타입 선택 -> 타입별 인증 구성 -> 인증/연결 점검 -> 공급자 model catalog 조회 -> 모델 선택 -> 저장 순서의 wizard다.
3. 등록된 행 전체를 선택하면 같은 editor에서 이름, URL/실행 프로필, 공급자가 반환한 모델, 활성 상태, `허용 데이터 등급`과 credential 교체를 수정한다.
4. credential은 password input에 새 값만 입력한다. 저장된 값은 placeholder로도 재주입하지 않는다.
5. `Agent 구성` 탭은 Agent 목록과 editor를 제공한다. 역할, 자동/수동 모델 선택, 공급자, 모델, 추론 강도, fallback, 권한, workspace, timeout/retry를 저장한다.
6. 수동 모드는 선택한 모델이 선택한 공급자/Runtime 소유이고 활성화된 경우에만 저장한다.
7. 수정 중 탭/항목 이동과 닫기는 변경사항 확인을 제공한다.
8. 모델 ID와 추론 강도는 인증 전에 입력받지 않는다. 공급자 catalog에 reasoning metadata가 있으면 그대로 사용하고, 검증 catalog 또는 공급자 기본값이면 그 출처를 구분한다.
9. 공식 비대화형 model catalog가 없는 CLI만 연결 성공 이후 고급 수동 model ID 입력을 허용한다.

## 보안 불변조건

- API 응답, Registry JSON, 로그, 오류, audit event에 credential 원문을 넣지 않는다.
- secret set/replace/delete endpoint는 loopback same-origin 요청만 허용하고 `no-store`를 사용한다.
- Windows에서는 DPAPI CurrentUser로 암호화하며 encrypted blob만 runtime storage에 둔다. 지원하지 않는 OS에서는 credential 입력을 disabled하고 이유를 표시한다.
- OpenAI/Gemini/Anthropic origin은 고정한다. OpenAI-compatible custom origin은 사용자가 확인하며 redirect는 거부한다.
- CLI 인증은 해당 CLI의 자체 계정 저장소를 사용한다. Ari가 token/cookie를 읽거나 복사하지 않는다.
- Project의 데이터 등급은 서버 저장값만 권위값으로 사용한다. 메시지 body의 민감도 override는 허용하지 않는다.
- Registry의 Provider/Runtime 확장 필드 안에서도 raw credential 이름을 재귀적으로 거부한다.
- 연결의 허용 데이터 등급은 versioned Provider/Runtime 정책으로 저장한다. 기존 사용자 연결은 원본 백업 뒤 `internal`로 한 번만 이관하고, 환경 seed는 해당 서버 정책을 유지한다.

## Acceptance

- [x] 타입 선택에 따라 필요한 입력과 인증 안내가 달라진다.
- [x] 인증 성공 전에는 모델 입력을 요구하지 않고, 성공 후 model catalog에서 선택한다.
- [x] user-managed 연결을 생성하고 행 선택으로 전체 설정을 다시 편집할 수 있다.
- [x] environment-managed seed가 사용자 등록 연결로 오인되지 않는다.
- [x] API credential은 set-only이며 Registry/public API/로그/fixture에 노출되지 않는다.
- [x] 연결 하나의 실패가 전체 catalog를 실패시키지 않는다.
- [x] 등록 연결의 허용 데이터 등급이 Settings, Composer와 실제 adapter에서 동일하게 적용된다.
- [x] 기존 사용자 연결은 백업 가능한 v1→v2 migration 뒤 내부 Project에서 선택 가능하다.
- [x] 브라우저가 메시지 body로 Project 데이터 등급을 낮출 수 없다.
- [x] 연결의 모델이 Agent editor의 공급자 종속 모델 선택에 나타난다.
- [x] Agent별 자동 또는 수동 provider/model/reasoning/fallback 정책을 생성·버전 수정할 수 있다.
- [x] 키보드, focus, Esc와 360/768/desktop 레이아웃을 검증한다.
- [x] typecheck, unit/integration, build, secret scan이 통과한다.

## 이번 범위 밖

- 브라우저 안의 대화형 CLI OAuth/login PTY
- 다중 Agent 실제 실행 그래프와 Work mode immutable dispatch
- 원격 Forge write, worktree 생성, 파일 write/delete/upload
