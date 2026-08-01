# AC-07 실제 원격 canary 실행서

상태: **실행 준비 완료, 사용자 사설망·TLS·실제 장치 필요**

기준일: 2026-08-01

## 1. 목적과 중단 조건

이 절차는 AC07-01~04의 실제 장치 증거를 수집하는 최대 1시간의 제한 canary다.
일반 LAN 공개, public tunnel, 방화벽 자동 변경과 영구 remote bind가 아니다.

다음 중 하나라도 맞으면 시작하지 않는다.

- listener 주소가 서버 PC의 실제 private overlay IPv4가 아님
- origin/RP ID가 사용자가 통제하는 완전한 private DNS 이름이 아니거나 certificate
  SAN과 일치하지 않음. IP literal, 단일 PC 이름과 제3자 wildcard DNS는 사용하지 않음
- private DNS가 선택한 서버 overlay IPv4로 해석되지 않음
- trusted CIDR가 RFC1918 또는 CGNAT 부분망이 아님
- TLS key가 symlink/junction이거나 canonical local file이 아님
- 만료시각이 현재보다 과거이거나 1시간을 초과함
- Agent Host schema v9 또는 production build 검증이 실패함

## 2. Process 전용 환경 설정

관리자 PowerShell을 요구하지 않는다. 값은 현재 launcher process에만 설정하고
`.env.local`, source, 문서나 Git에 기록하지 않는다.

```powershell
$env:ARI_REMOTE_BIND_ENABLED = "1"
$env:ARI_REMOTE_ORIGIN = "https://<private-overlay-dns>:<tls-port>"
$env:ARI_REMOTE_RP_ID = "<private-overlay-dns>"
$env:ARI_REMOTE_TRUSTED_CIDRS = "<private-overlay-cidr>"
$env:ARI_REMOTE_TLS_CERT_PATH = "<absolute-canonical-cert-path>"
$env:ARI_REMOTE_TLS_KEY_PATH = "<absolute-canonical-key-path>"
$env:ARI_REMOTE_CANARY_MODE = "1"
$env:ARI_REMOTE_CANARY_EXPIRES_AT = (Get-Date).ToUniversalTime().AddMinutes(45).ToString("o")
$env:ARI_REMOTE_ADMIN_PORT = "3101"
```

인증서와 key 원문을 명령행 인자로 전달하지 않는다. key file 권한은 해당 Windows
사용자와 필요한 서비스 계정으로 제한한다.

## 3. Listener를 열지 않는 preflight

```powershell
npm run preflight:ac07:remote-canary -- --hostname <private-overlay-ip> --port <tls-port>
```

성공 JSON은 `ready:true`, local interface/CIDR/TLS/RP/DNS binding, certificate
hash와 만료시각만 포함한다. Windows ACL에 Everyone, Authenticated Users,
BUILTIN Users 또는 Guests 읽기 권한이 있으면 실패한다. key path와 key 원문은
출력하지 않는다. 실패하면 원인을 수정하고 다시 수행하며 launcher를 시작하지 않는다.

## 4. Agent Host와 Web canary 단일 실행

```powershell
npm run dev:agent-cloud:remote-canary -- -RemoteHostname <private-overlay-ip> -Port <tls-port>
```

launcher는 다음을 순서대로 수행한다.

1. 같은 preflight 재검증
2. Agent Host schema v9 build와 production Web build
3. WebSocket을 포함한 production custom Gateway와 임시 48-byte Host token으로
   loopback Host 기동
4. private overlay IPv4에 HTTPS listener, `127.0.0.1:3101`에 admin listener 기동
5. 승인 만료시 Web listener 자동 종료
6. Web 종료 뒤 Agent Host safe drain과 writer marker 해제

서버 PC의 설정 화면은 `http://127.0.0.1:3101`에서 연다. 원격 장치에는 이 admin
주소나 일반 Settings route를 제공하지 않는다.

## 5. 첫 모바일 장치 연결

1. 서버 PC의 설정 → 원격 장치 및 세션에서 `모바일 연결 링크`를 누른다.
2. 5분 one-shot 링크를 대상 모바일 장치로 전달한다.
3. 모바일은 private overlay에 연결된 상태에서 링크를 연다.
4. 주소 fragment가 즉시 제거됐는지 확인한다.
5. `이 장치 연결`을 눌러 실제 platform Passkey를 등록한다.
6. 이어서 `Passkey로 로그인`하고 상단 상태가 `실시간`인지 확인한다.

링크를 두 번째로 사용하거나 만료 뒤 사용하면 실패해야 한다.

## 6. AC07-01~04 검증표

| ID | 실제 장치 절차 | 합격 증거 |
|---|---|---|
| AC07-01 | 미로그인/시크릿 창에서 `/api/remote/inbox`와 Run URL 요청 | HTTP 409, transcript/file/action metadata 0 |
| AC07-02 | 모바일 `실시간` 상태에서 서버 PC가 해당 장치를 폐기 | 1초 수준으로 `재연결 중`, 폐기 안내, 이후 HTTP 409 |
| AC07-03 | 원격 UI와 직접 URL에서 R2/R3, terminal, Settings, Forge write 시도 | control/route 없음 또는 fail-closed, 상태 변경 0 |
| AC07-04 | 질문 답변 → R1 승인/거절 → Run/Task → artifact/diff 확인 | 각 화면 성공, private content와 절대경로 노출 0 |

장치 폐기 뒤 다시 로그인하려면 기존 credential을 재활성화하지 않고 새 one-shot
초대로 새 장치를 등록해야 한다.

## 7. 종료와 rollback

- 정상 종료: `Ctrl+C` 또는 승인 만료를 기다린다.
- Web 종료 뒤 launcher가 Agent Host safe drain을 완료할 때까지 shell을 닫지 않는다.
- 아래 process 환경을 제거한다.

```powershell
Get-ChildItem Env:ARI_REMOTE_* | Remove-Item
```

- `npm run dev:agent-cloud`를 다시 실행하고 `127.0.0.1:3100`만 열리는지 확인한다.
- OS 방화벽 또는 overlay ACL을 사용자가 별도로 변경했다면 사용자가 원래 상태로
  되돌린다. Ari는 이를 자동 변경하지 않는다.

## 8. 최종 판정 기록

실행일, 장치 종류, Passkey 종류, preflight의 certificate hash, canary 만료시각,
AC07-01~04 pass/fail과 revoke 관측시간만 기록한다. token, cookie, pairing URL,
credential ID, CSRF, absolute path와 private content는 evidence에 넣지 않는다.

모든 항목이 통과한 뒤에만 `docs/agent-cloud/acceptance-matrix.md`의 AC07-01~04를
운영 완료로 변경한다. 하나라도 실패하면 기본 loopback 상태로 rollback하고
AC-07 Final을 완료로 표시하지 않는다.
