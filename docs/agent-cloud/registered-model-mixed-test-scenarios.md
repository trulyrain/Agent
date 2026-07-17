# 등록 모델 혼합 테스트 시나리오

## 목적

Settings에서 사용자가 등록하고 `ready`로 확인한 공급자·Runtime·모델이 같은 정책으로 Composer에 반영되고, 선택한 Provider/model/reasoning이 실제 dispatch와 실행 이력에 정확히 남는지 검증한다.

`선택 가능`은 다음 조건을 모두 만족한다는 뜻이다.

- 사용자 등록 연결이며 활성 상태
- 공급자 인증 또는 CLI 로그인 확인
- 서버가 확인한 model catalog에 포함되고 모델이 활성 상태
- Ari에 실제 dispatch adapter가 구현됨
- 현재 Thread의 Chat/Work mode 지원
- Project 데이터 민감도가 연결의 `허용 데이터 등급` 이하

실제 응답은 인증 만료, quota, 네트워크와 공급자 장애의 영향을 받으므로 별도 canary에서 확인한다.

## 공통 준비

1. 실제 사용자 `data/ari.json`과 workspace를 자동 테스트에 사용하지 않는다.
2. 자동 테스트는 임시 `ARI_DATA_DIR`와 임시 workspace에서 실행한다.
3. 실제 CLI canary는 `Chat`, read-only sandbox, 무해한 짧은 프롬프트를 사용한다.
4. PC 정보 요청은 `server-tool` 경로로 분기되므로 모델 호출 확인 문장으로 사용하지 않는다.
5. 성공 판정은 모델의 자기소개가 아니라 응답의 Provider/model/reasoning과 `ExecutionSnapshot`을 기준으로 한다.

## S1 — 등록과 허용 데이터 등급

1. Settings에서 Provider 또는 CLI Runtime을 추가한다.
2. 설치·인증·catalog 세 단계가 준비됨인지 확인한다.
3. 모델을 두 개 이상 활성화한다.
4. `허용 데이터 등급`을 `내부`로 저장한다.
5. Settings를 닫고 `내부` Project의 Chat 대화에서 공급자와 모델이 선택 가능한지 확인한다.
6. 연결을 `공개`로 낮추면 같은 Project에서 모델이 비활성화되고 모델 행에 정확한 원인이 표시되는지 확인한다.
7. 다시 `내부`로 저장하면 서버 재시작 없이 선택 가능 상태가 복원되는지 확인한다.

## S2 — 여러 Provider와 모델을 번갈아 선택

테스트 catalog:

- Provider A: Model A1 (`low`, `high`), Model A2 (`auto`)
- Provider B: Model B1 (`medium`), Model B2 (`auto`)

같은 Chat 대화에서 다음 순서로 메시지를 보낸다.

1. A1 + `low`
2. A2 + `auto`
3. B1 + `medium`
4. A1 + `high`

각 요청에서 다음을 검증한다.

- Composer pill의 모델과 추론 강도
- POST의 `preferredProvider`, `preferredModel`, `reasoningEffort`
- assistant 응답의 실제 Provider와 model
- requested/resolved Provider·model·reasoning이 일치하는 `ExecutionSnapshot`
- 네 응답이 동일 Thread 순서로 저장됨

## S3 — 새로고침과 Project/대화 전환

1. S2 완료 후 페이지를 새로고침한다.
2. 마지막 모델 선택과 전체 대화 이력이 복원되는지 확인한다.
3. 다른 Project와 대화로 이동했다가 돌아온다.
4. 메시지·Run·모델 provenance가 다른 대화와 섞이지 않는지 확인한다.

## S4 — 차단 조건

1. `공개` 한도의 모델은 `내부` Project에서 선택할 수 없어야 한다.
2. Chat 전용 모델은 Work에서 선택할 수 없어야 한다.
3. 등록 전용 Gemini CLI/Claude Code는 Composer에 나타나지 않아야 한다.
4. 공급자 또는 모델을 비활성화하면 catalog 새로고침 후 Composer에서 제거되어야 한다.
5. 제거된 모델을 직접 API로 지정하면 실제 Provider 호출 전에 `409`로 거부되어야 한다.
6. 메시지 body로 Project 민감도를 낮추려는 `sensitivity` 필드는 `400`으로 거부되어야 한다.
7. 지원하지 않는 reasoning을 보내면 실제 Provider 호출 전에 거부되어야 한다.

## S5 — 부분 장애와 수동 복구

1. Provider A가 인증 또는 응답 오류를 반환하도록 한다.
2. 실패한 assistant 메시지에 redaction된 실제 원인이 표시되는지 확인한다.
3. Provider B/Model B1으로 수동 변경한다.
4. 같은 대화의 다음 메시지가 성공하고 정확한 새 provenance를 남기는지 확인한다.
5. Provider A 장애가 Provider B catalog와 Chat을 중단시키지 않는지 확인한다.

## S6 — 실제 Codex CLI 혼합 canary

사전 점검:

```powershell
Get-Command codex -CommandType Application
codex --version
codex login status
codex debug models
```

격리된 Ari 데이터와 workspace에서 계정 catalog에 실제 표시된 모델만 골라 다음 순서로 실행한다.

1. Sol 계열 + 낮음
2. Terra 계열 + 보통
3. Luna 계열 + 자동
4. 다른 등록 공급자 모델
5. 첫 Codex 모델로 복귀

각 호출은 `--ephemeral`, `--sandbox read-only`, scoped workspace에서 실행한다. 실제 CLI가 보고한 usage가 있으면 `cli_reported`, 없으면 `estimated` 또는 `unavailable`로 기록하고 임의 확정값을 만들지 않는다.

## 2026-07-17 실행 결과

실제 사용자 Registry와 workspace는 사용하지 않았다. production build를 임시 `ARI_DATA_DIR`와 임시 workspace, loopback 전용 포트에서 실행하고 종료 후 임시 데이터와 로그를 삭제했다.

| 순서 | Runtime / 모델 | 추론 | HTTP·dispatch | requested/resolved | 답변 지시 |
| --- | --- | --- | --- | --- | --- |
| 1 | Codex / `gpt-5.6-sol` | `low` | 성공 | 일치 | marker 일치 |
| 2 | Codex / `gpt-5.6-terra` | `medium` | 성공 | 일치 | marker 일치 |
| 3 | Antigravity / `Gemini 3.5 Flash (Low)` | `auto` | 성공 | 일치 | 계획형 문장 반환 |
| 4 | Codex / `gpt-5.6-luna` | `auto` | 성공 | 일치 | marker 일치 |
| 5 | Codex / `gpt-5.4-mini` | `low` | 성공 | 일치 | marker 일치 |

- 동일 Thread에 사용자 5개와 assistant 5개, 총 10개 메시지가 순서대로 저장됐다.
- Codex 4회의 실제 CLI 보고 토큰은 53,755개였다.
- Antigravity 1회의 추정 토큰은 332개였다.
- 전체 토큰은 54,087개이며 Agent 역할은 모두 `main`이었다.
- 구독 CLI의 USD 비용 telemetry는 없으므로 비용은 `측정 불가`다.
- Antigravity는 더 이상 `503`이나 선택 불가가 아니지만, plan sandbox에서 단순 Chat 지시를 계획 문장으로 바꾸는 품질 문제는 별도 개선 대상이다.

### All4land 외부 API 포함 추가 canary

사용자가 격리된 Settings에서 All4land OpenAI-compatible 연결을 등록한 뒤, 같은 Chat에서 외부 API와 두 CLI Runtime을 번갈아 호출했다. 발견 catalog에는 18개 모델 ID가 있었지만 아래 두 Chat 모델만 실제 응답까지 검증했으며, 나머지는 `미검증`이다.

| 순서 | Provider / 모델 | 추론 | HTTP·dispatch | requested/resolved | 답변 지시 |
| --- | --- | --- | --- | --- | --- |
| 1 | All4land / `b200/minimax-m3` | `auto` | 성공 | 일치 | marker 일치 |
| 2 | Codex / `gpt-5.6-sol` | `low` | 성공 | 일치 | marker 일치 |
| 3 | Antigravity / `Gemini 3.5 Flash (Low)` | `auto` | 성공 | 일치 | 계획형 문장 반환 |
| 4 | All4land / `b200/qwen-3.6-27b` | `auto` | 성공 | 일치 | marker 일치 |

- 동일 Thread에 사용자 4개와 assistant 4개, 총 8개 메시지가 순서대로 저장됐다.
- assistant 4개의 실제 Provider·모델·추론 강도 metadata가 모두 요청과 일치했다.
- All4land `b200/minimax-m3`는 `provider_reported` 281토큰, `b200/qwen-3.6-27b`는 `provider_reported` 1,075토큰이었다.
- Codex는 `cli_reported` 14,764토큰, Antigravity는 `estimated` 364토큰이었다.
- 이 4회 canary의 합계는 입력 15,479, 출력 1,005, 총 16,484토큰이며 Agent 역할은 모두 `main`이었다.
- 모든 호출의 USD 비용 telemetry는 없으므로 비용은 `측정 불가`다.
- 격리 서버 전체에는 등록 과정에서 사용자가 먼저 실행한 All4land 1회 860토큰이 추가로 있었으며, 따라서 격리 서버 총계는 5회 17,344토큰이다. 위 canary 합계에는 이를 섞지 않았다.
- All4land 두 모델은 실제 Chat 응답과 모델 전환을 확인했다. catalog의 나머지 16개 모델이 모두 Chat에 적합하거나 응답 가능하다는 의미는 아니다.

### 자동 10회 혼합 dispatch conformance

외부 호출과 사용자 데이터를 사용하지 않는 격리 fixture에서 두 OpenAI Provider와 네 모델을 등록하고 같은 Chat에 10회 교차 dispatch했다.

- Provider별 호출은 5회씩이며 매 순서에서 비선택 Adapter 호출 수가 증가하지 않았다.
- `auto` 추론은 Provider request에 reasoning override를 넣지 않고, `low`·`medium`·`high`는 정확한 값만 전달했다.
- 10회 모두 응답 Provider/model과 requested/resolved Provider/model/reasoning이 일치했다.
- 10개 assistant message의 actual/requested metadata와 `ExecutionSnapshot`이 재조회 후에도 일치했다.
- 별도 재시작 fixture에서 등록 Provider·Model·Main Agent 기본값과 완료 assistant provenance가 새 Store·Runtime·Gateway에서도 복원됐다.

## 완료 판정

- 등록·ready·정책 허용 모델의 Composer 선택 실패 0건
- 요청값과 실제 Provider/model/reasoning 불일치 0건
- 민감도·mode·reasoning 우회 0건
- 다른 대화/Project 이력 혼입 0건
- 한 Provider 장애로 다른 catalog가 사라지는 사례 0건
- credential·token·CLI 계정 자료의 browser/log/fixture 노출 0건
- 실제 canary를 실행하지 못한 모델은 `미검증`으로 보고
