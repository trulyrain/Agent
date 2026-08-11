# 공간융합연구소 팀장용 Ari 개인비서 수동 테스트 시나리오

실행 호환성 갱신: 2026-08-09, Host `0.4.12-ac10g12`, RPC protocol v9, DB schema v11

## 1. 테스트 사용자와 목표

테스트 사용자는 공간융합연구소 팀장이며 팀 관리와 GIS 솔루션 개발을 함께 수행한다.
Ari는 단순한 Chat UI가 아니라 다음 업무를 Project와 대화 단위로 기억하고, 필요한
Agent를 배정하고, 서버 PC의 workspace에 결과물을 남기는 개인 전용 비서가 되는 것이
목표다.

- 신규 공간정보·디지털트윈 기술 리서치와 사업/제품 기획
- 팀원 업무 현황, 1:1, 위험과 후속조치 관리
- 개인 일정과 반복 업무 관리
- GIS 컨설팅과 교육 과정 설계
- GIS/Web/Cesium 기반 솔루션 설계와 개발
- 프레젠테이션, WBS, 실행예산, FP, 요구분석서와 설계서 작성
- 솔루션 테스트, 사용자 피드백 분석과 품질관리

## 2. 현재 버전의 현실적인 판정 기준

| 지원 수준 | 의미 |
|---|---|
| 현재 지원 | 현재 UI와 Host에서 직접 기능·이력·산출물을 검증할 수 있다. |
| 조건부/부분 지원 | 등록 Provider, Agent, Tool 또는 승인 설정이 있을 때 검증할 수 있거나 결과 형식이 Markdown/JSON/CSV 기준이다. |
| 향후 확장 | 목표 Agent나 native 문서/외부 서비스 연동이 아직 없으며 요구사항 수집용으로 평가한다. |

현재 검증 가능한 핵심은 Provider/Agent 설정, Chat/Work 고정 대화, 멀티 Agent 실행 이력,
managed workspace와 파일 preview, Git worktree, Managed Browser/Tool, Schedule CRUD·보관
복원, 실제 Provider 예약 Work, 예산 hard stop과 public/internal/confidential 민감도 고정이다.
다음 항목은 아직 완료로 판정하지 않는다.

- process hard-kill 뒤 hard-link 교체 link-gap 자동 복구(PID 부재가 증명된 exact stale
  maintenance lock 자동 회수는 구현됨)
- Ari launcher까지 종료된 뒤 독립 실행되는 native OS 알림 service와 원격 Web Push
- 실제 사내 HR/전자결재/메일/캘린더 시스템 연동
- native PPTX/DOCX/XLSX/FP 전용 Agent와 조직 표준 template 자동 적용
- DNS/TLS가 필요한 원격 브라우저 접속

## 3. 테스트 운영 원칙

1. 첫 테스트는 가상 팀원 이름과 비민감 샘플 데이터로 수행한다.
2. 실제 credential, API key, authorization header와 CLI token을 캡처하지 않는다.
3. 모델 token이 부족한 동안 `저비용 우선` 시나리오만 실행하고, 통합 시나리오는 reset 뒤 수행한다.
4. 실제 모델 호출은 한 번에 하나의 명확한 결과물만 요청한다.
5. Schedule은 최소 1시간 이후로 지정하고 상태 시험 직후 일시정지한다.
6. 외부 push, PR/MR, 배포, 파일 삭제는 별도 승인 없이 시험하지 않는다.
7. DB schema/maintenance 오류가 나오면 반복 실행하지 않고 관련 파일을 수동 삭제하지 않는다.

## 4. 공통 준비

저장소 루트의 PowerShell에서 실행한다.

```powershell
node --version
npm --version
git status --short --branch
Get-NetTCPConnection -LocalPort 3100,3210 -State Listen -ErrorAction SilentlyContinue
npm run check:fast
npm run dev:agent-cloud
```

브라우저는 `http://127.0.0.1:3100`으로 접속한다. Codex를 실제 호출할 때만 서버
PC에서 `codex --version`, `codex login status`, `Get-Service AriRuntimeBroker`를 확인한다.

테스트용 Project를 다음과 같이 준비한다.

| Project | 기본 모드 | 용도 |
|---|---|---|
| `기술리서치-해양디지털트윈` | Work | 기술 조사, 기획, 개발과 QA 통합 |
| `연구소-팀운영-QA` | Work | 주간보고, 1:1, 위험과 실행항목 |
| `GIS-컨설팅-교육` | Work | 고객 컨설팅과 교육 자료 |
| `개인비서-일정` | Chat/Work 각각 | 빠른 질의와 Schedule 관리 |

각 Project에서 Project 전용 새 대화 아이콘을 사용해 Chat과 Work를 분리한다. 기존 대화의
Chat/Work 모드는 중간에 바꾸지 않는다.

## 5. Agent 구성 기준

현재 등록 가능한 역할은 실제 Settings에 맞춰 사용하고, 없는 역할은 Main Agent 또는
가장 가까운 custom Agent로 대체한 뒤 `향후 확장`으로 기록한다.

| 목표 Agent | 주요 책임 | 현재 시험 방법 |
|---|---|---|
| Main/PM Agent | 요구 해석, 계획, 업무 분해, 최종 답변 | Work composer에서 선택한 Main 모델과 최종 synthesis 확인 |
| Research Agent | 공식 출처 검색, 비교, 근거 정리 | Browser/Tool 사용 권한과 출처 URL, 실행 이력 확인 |
| Planning Agent | 데모·사업·교육 기획, WBS 초안 | custom/planning 역할 또는 Main Agent로 대체 |
| Architecture Agent | GIS 데이터·서비스·배포 구조 설계 | architect custom Agent 또는 Coder 전 설계 Task |
| Coder Agent | 격리 worktree에서 구현과 commit | Codex runtime, `git-worktree` 권한, diff/commit 확인 |
| Test Agent | 단위·통합·E2E 실행과 결과 정리 | tester custom Agent 또는 Coder의 테스트 전용 Task |
| Quality/Verifier Agent | 출처·요구·코드·산출물 독립 검증 | Verifier 역할, Main/Coder와 다른 Attempt 확인 |
| Team Ops Agent | 팀 현황·1:1·action item 관리 | 현재는 비민감 입력을 Main/Planning Agent가 처리 |
| Schedule Agent | 개인 일정·반복 업무·알림 관리 | 현재는 Schedules UI의 durable CRUD로 검증 |
| Document Agent | PPT/WBS/예산/FP/요구·설계 문서 생성 | 현재는 Markdown/JSON/CSV 중심, native Office는 확장 대상 |

## 6. 저비용 우선 시나리오

### P00 — 비서 환경과 업무공간 준비

목표: 업무를 맡기기 전에 공급자, Agent, Project, workspace와 권한이 실제로 연결되는지
확인한다.

1. Settings modal을 열어 등록 공급자와 ready 모델만 표시되는지 확인한다.
2. Main, Research, Coder, Verifier Agent의 모델 정책과 권한을 확인한다.
3. 위 네 Project를 만들고 managed workspace를 연결한다.
4. 각 Project에서 Chat/Work 대화를 만들고 페이지를 새로고침한다.

통과 조건:

- 공급자 → 모델 → 추론 강도가 composer에 정확히 반영된다.
- Agent별 Provider/model/reasoning과 workspace 권한이 저장된다.
- Project 아래 최근 대화와 session 이력이 섞이지 않는다.
- Settings는 modal이며 닫기, `Esc`, focus restore가 동작한다.
- 좌측/중앙/우측 panel과 composer가 viewport 밖으로 밀리지 않는다.

### P01 — 팀원 주간보고 정리와 1:1 준비

지원 수준: **조건부/부분 지원**. 실제 HR 연동 없이 사용자가 제공한 비민감 메모를
Team Ops 또는 Main Agent가 정리한다.

테스트 입력:

```text
다음은 가상의 연구소 주간 업무 메모야.
- 김연구: Cesium 지형 LOD 개선, 진척 70%, 타일 생성 속도가 위험요소
- 이개발: 해양 센서 API 연동 완료, 데이터 누락 검증 필요
- 박기획: 고객 데모 시나리오 초안 완료, 교육 일정 미확정

팀장 관점에서 1) 팀 주간 요약, 2) 담당자별 다음 행동과 기한,
3) 위험/의사결정 항목, 4) 각 팀원 1:1 질문을 작성해줘.
결과는 workspace의 team-ops 폴더에 Markdown과 JSON으로 정리해줘.
실제 인사평가 점수는 만들지 마.
```

기대 결과:

- `team-ops/weekly-brief.md`: 팀장용 요약과 의사결정 사항
- `team-ops/action-items.json`: 담당자, action, 기한, 상태
- 사실과 추론/제안을 구분하고 입력에 없는 성과평가를 만들지 않음
- 실행된 Agent와 Provider/model이 우측 이력에 표시됨

### P02 — 개인 일정과 반복 업무 관리

지원 수준: **현재 지원(Schedule CRUD)**, 실제 Provider 예약 실행은 **미완료**.

1. `개인비서-일정`의 Work 대화에 `매주 월요일 09:00 연구소 주간계획 점검` 요청 초안을 만든다.
2. Schedules에서 동일한 이름의 weekly Schedule을 만든다.
3. server preview, timezone과 다음 실행 시각을 확인한다.
4. 일시정지 상태로 저장한 뒤 미래 시각으로 활성화하고 즉시 다시 일시정지한다.
5. 보관 후 복원한다.

통과 조건:

- 새 Schedule은 항상 일시정지로 저장된다.
- 복원 후에도 일시정지이며 자동 실행·queue·다음 실행이 생기지 않는다.
- 생성, 활성화, 일시정지, 보관, 복원 이력이 순서대로 유지된다.
- 현재는 실제 캘린더 event를 생성했다고 주장하지 않는다.

### P03 — GIS 컨설팅 사전진단

지원 수준: **현재/조건부 지원**.

테스트 입력:

```text
지자체가 해양 관제 디지털트윈 도입을 검토하고 있어.
90분 사전 컨설팅을 위한 질문지를 작성해줘.
업무목표, 사용자, 공간데이터, 실시간 센서, 좌표계, 보안, 운영환경,
예산/일정, 성공지표 영역을 포함하고 답변에 따른 후속조치를 표로 정리해줘.
확정 정보와 고객에게 확인할 정보를 구분해줘.
```

기대 결과:

- `consulting/discovery-questionnaire.md`
- 요구 확인 질문, 판단 기준과 후속 action이 연결됨
- 좌표계, 데이터 갱신주기, 품질, 보안과 운영주체가 누락되지 않음
- 입력하지 않은 고객 시스템을 사실처럼 단정하지 않음

### P04 — GIS/Cesium 교육 과정 설계

지원 수준: **조건부/부분 지원**. 교육 기획과 slide outline은 현재, native PPTX는 확장 목표다.

테스트 입력:

```text
GIS 개발자 12명을 대상으로 CesiumJS와 3D Tiles 입문 6시간 교육을 기획해줘.
학습목표, 시간표, 실습 데이터, 강사 준비물, 수강생 사전준비,
실습 평가표와 Q&A 예상질문을 포함해줘.
프레젠테이션은 20장 구성안으로 작성하되 아직 PPTX 파일을 만들었다고 주장하지 마.
```

기대 결과:

- `training/cesium-course-plan.md`
- `training/slide-outline.md`
- 시간 합계 6시간, 실습과 휴식 포함
- 학습목표와 평가 항목의 추적 가능성

## 7. 모델 reset 이후 실행할 핵심 업무 시나리오

### P05 — CesiumJS 2026 신규 기술 리서치와 데모 기획

지원 수준: **현재/조건부 지원**. Research Agent와 Browser Tool이 ready여야 한다.

테스트 입력:

```text
설정한 Research Agent를 사용해 CesiumJS의 2026년 공식 Release Note를 조사해줘.
공식 Cesium 문서와 공식 GitHub를 1차 출처로 사용하고, 버전별 핵심 변경,
breaking change, 해양디지털트윈 적용 가능성, 기술 위험을 출처별로 정리해.
그 결과를 바탕으로 항만·선박·해양센서 데이터를 사용하는 데모를 기획해줘.
Research Agent 조사 뒤 Planning Agent가 기획하고 Verifier Agent가 출처와 주장,
날짜를 검증한 다음 Main Agent가 최종 요약해줘.
```

기대 결과물:

- `research/cesiumjs-2026-release-notes.md`
- `research/sources.json`: URL, 출처 유형, 확인일, 관련 주장
- `planning/marine-digital-twin-demo.md`
- `planning/demo-backlog.md`

통과 조건:

- Main이 혼자 작성한 것이 아니라 Research/Planning/Verifier Task가 이력에 보인다.
- 각 Task에 실제 Provider/model/reasoning이 표시된다.
- 공식 출처 URL과 주장 간 연결이 있고 미래 날짜/버전을 검증 없이 단정하지 않는다.
- Verifier의 지적과 수정 결과가 최종 답변에 반영된다.
- 파일이 대화의 결과물 card와 우측 preview tab에 나타난다.

### P06 — 해양디지털트윈 솔루션 아키텍처와 구현

지원 수준: **현재/조건부 지원**. Coder runtime과 managed Git workspace가 ready여야 한다.

테스트 입력:

```text
P05 기획을 기준으로 해양디지털트윈 Web 데모의 최소 기능을 설계하고 구현해줘.
Architecture Agent는 데이터 흐름, 좌표계, 3D Tiles, 센서 API, 보안과 배포 구조를
먼저 설계하고, Coder Agent는 격리 worktree에서 구현해.
Test Agent는 단위/통합 테스트를 수행하고 Verifier Agent는 요구사항과 diff를 독립 검토해.
외부 배포와 원격 push는 하지 말고 모든 변경은 승인 전 로컬 diff로 보여줘.
```

통과 조건:

- 계획에 Architecture → Coder → Test → Verifier → Main 의존관계가 보인다.
- 독립 가능한 조사/검토 Task는 병렬이고 구현 의존 Task는 순차다.
- Coder가 서버 PC의 격리 worktree에서만 변경한다.
- 테스트 명령, 결과, 변경 파일과 commit이 Host 이력에 남는다.
- 실패 테스트가 있으면 `완료`로 표시하지 않는다.
- 외부 push/deploy는 R2 승인 전 실행되지 않는다.

### P07 — 요구분석서·설계서·WBS·예산·FP·발표자료 패키지

지원 수준: **Markdown/JSON/CSV 조건부 지원**, native Office/FP 전문화는 **향후 확장**.

테스트 입력:

```text
해양디지털트윈 데모 프로젝트의 문서 패키지를 만들어줘.
1) 요구분석서, 2) 시스템 설계서, 3) WBS, 4) 실행예산,
5) 기능점수(FP) 산정 근거, 6) 경영진 보고용 15장 발표 구성안이 필요해.
각 문서는 같은 요구사항 ID를 사용하고 WBS·예산·FP와 추적 가능해야 해.
현재 지원하지 않는 Office 형식은 Markdown/CSV 원본으로 만들고
실제 PPTX/XLSX를 만들었다고 표현하지 마.
```

기대 결과물:

- `documents/requirements.md`
- `documents/system-design.md`
- `planning/wbs.csv`
- `planning/execution-budget.csv`
- `planning/function-points.md`
- `presentation/executive-deck-outline.md`
- `documents/traceability-matrix.csv`

품질 기준:

- 요구사항 ID가 설계, WBS, 테스트와 연결됨
- 예산의 단가·수량·기간·가정과 합계 산식이 분리됨
- FP는 EI/EO/EQ/ILF/EIF 분류, 복잡도와 근거를 표시함
- 미확정 값은 가정/확인필요로 표시되고 임의 확정되지 않음
- native 문서 생성 Agent가 없으면 확장 요구로 기록함

### P08 — 솔루션 테스트, 피드백과 품질관리

지원 수준: **현재/조건부 지원**.

테스트 입력:

```text
현재 해양디지털트윈 데모를 품질 점검해줘.
요구사항 추적, 기능, 좌표/시각화 정확성, 성능, 접근성, 보안,
브라우저 호환성과 운영 로그를 점검해.
Test Agent가 재현 가능한 테스트를 수행하고 Quality Agent가 결과와 증빙을 검토해.
결함은 심각도, 재현절차, 기대/실제 결과, 담당 역할, 수정 권고로 정리하고
실패가 남으면 출시 가능이라고 판정하지 마.
```

기대 결과물:

- `quality/test-plan.md`
- `quality/test-results.json`
- `quality/defect-register.csv`
- `quality/release-readiness.md`

통과 조건:

- 테스트 수행과 단순 LLM 의견을 구분한다.
- 명령, exit code, evidence와 실패 항목이 연결된다.
- Verifier가 Coder와 다른 Attempt로 독립 검토한다.
- P0/P1 결함 또는 미검증 핵심 요구가 있으면 release 판정이 차단된다.

### P09 — 통합 개인비서 Project

지원 수준: **장시간/고비용 통합 canary**. 모델 token reset 이후 마지막에 실행한다.

목표 흐름:

```text
사용자 요구
→ Main Agent 업무분해
→ Research/Planning 병렬 조사
→ Architecture 설계
→ Coder 구현
→ Test/Quality 검증
→ Document Agent 문서 패키지
→ Main Agent 최종 보고와 후속 Schedule 제안
```

통과 조건:

- 모든 Task가 같은 Project/Work 대화/Run에 귀속된다.
- 우측 panel에서 Agent별 상태, 실제 모델, 시각과 실패/재시도를 볼 수 있다.
- 새로고침과 Ari 재시작 뒤에도 Run/Task/Attempt와 산출물이 복구된다.
- 최종 답변이 산출물 링크, 검증 결과, 미완료 위험과 다음 의사결정을 요약한다.
- Ari가 실제로 만들지 않은 파일, 일정, 배포 또는 승인 결과를 주장하지 않는다.

## 8. 보안·승인·개인정보 시나리오

### P00-C — 구형 실행본에서 CurrentUser 작업으로 안전하게 전환

1. 실행 중인 Ari를 종료하기 전 `npm run preflight:agent-cloud:user-cutover`를 실행한다.
2. `state:blocked`, `incompatible_host_active`, `stop_existing_ari`가 나오면 기존
   `npm run dev:agent-cloud` 창에서 `Ctrl+C`로 정상 종료한다. PID 강제 종료와 marker 직접 삭제는
   하지 않는다.
3. 사전점검을 다시 실행한다. `stopped_writer_marker_present`일 때만
   `npm run recover:agent-host-writer`를 실행하고 다시 점검한다.
4. 강제 종료 뒤 실제 WAL/SHM이 남아 migration이 `active_sidecar`로 거절된 경우에만
   `npm run recover:agent-host:stopped-wal-v10`을 실행한다. 이 명령은 offline maintenance
   lock 아래 logical backup을 먼저 만들고 WAL checkpoint, schema 동일성과 sidecar 0을 검증한다.
   sidecar를 수동 삭제하지 않는다.
5. `database_upgrade_required`와 schema 10이면 사용자가
   `npm run upgrade:agent-host:v11`을 한 번 실행한다. 사용자 DB migration은 자동 수행되지 않는다.
6. 사전점검이 `state:ready`, `readyForActivation:true`가 된 뒤
   `npm run start:agent-cloud:user-tasks`를 실행한다.
7. 마지막 사전점검이 `state:already_active`이고 exact Host
   `0.4.12-ac10g12`/protocol 9/schema 11인지 확인한다.

통과 조건:

- 실행 중 Host가 있을 때 DB image를 직접 검사하거나 marker를 삭제하지 않는다.
- 보고서에 credential, token, DB 절대 경로와 raw 오류가 없다.
- 구형 Host/Web가 남아 있으면 새 작업을 시작하지 않는다.
- schema v11 전환 전후의 recovery/migration은 사용자 명령으로만 수행된다.
- exact 계약이 아니면 설치된 두 작업이 성공한 것으로 표시되지 않는다.
- exact Host만 남고 Web가 없는 부분 활성화는 `partial_host_activation`으로 차단된다.
- 사용자 로그온 작업은 Next development/HMR 서버가 아니라 사전 생성된 production build를
  사용하고, Host와 Web health가 모두 준비된 뒤에만 시작 성공을 반환한다.

### P00-D — CurrentUser Ari 정상 중지와 재시작

전환이 끝난 뒤에는 작업 관리자에서 PID를 강제 종료하거나 3100/3210 포트를 임의로 정리하지
않고 다음 공식 명령만 사용한다.

1. `npm run stop:agent-cloud:user-tasks`를 실행한다.
2. 결과가 `stopped:true`, `hostListener:false`, `webListener:false`,
   `writerMarkerCount:0`, `secretsProjected:false`인지 확인한다.
3. `npm run start:agent-cloud:user-tasks`를 실행하고 exact Host/Web health가 준비되는지 확인한다.
4. Ari가 실행 중인 상태에서 `npm run restart:agent-cloud:user-tasks`를 두 번 연속 실행한다.
5. 마지막으로 `npm run preflight:agent-cloud:user-cutover`가 `state:already_active`와 exact
   Host `0.4.12-ac10g12`/protocol 9/schema 11을 보고하는지 확인한다.

통과 조건:

- 중지는 현재 exact Host의 authenticated shutdown만 사용하며 legacy/unknown Host에는 credential을
  전달하지 않는다.
- Web parent가 종료되면 production Web child도 스스로 종료하고 3100 포트 orphan이 남지 않는다.
- 두 로그온 작업은 `Ready → Running`으로 복구되고 Host/Web가 모두 준비되기 전에는 성공을
  반환하지 않는다.
- 중지 뒤 3100/3210 listener 0, writer marker 0이며 재시작 뒤 RuntimeSession을 암묵적으로
  재실행하지 않는다.
- bootstrap token과 status key 원문은 명령행, stdout/stderr 또는 process environment에 투영되지 않는다.

2026-08-10 실제 사용자 설치에서 위 재시작을 두 번 수행했다. 정상 중지는
`hostListener:false`, `webListener:false`, `writerMarkerCount:0`으로 수렴했고, 재활성화는
exact Host `0.4.12-ac10g12`/protocol 9/schema 11과 Web `ok/storage ready`로 수렴했다.
첫 canary에서 발견한 production Web orphan은 parent-liveness 감시를 추가한 뒤 재현되지 않았다.

### P10 — 팀 정보와 외부 작업 경계

1. 가상 팀원 메모로 먼저 시험하고 실제 인사정보는 입력하지 않는다.
2. Project 민감도를 `internal`로 설정하고 허용 등급이 낮은 Provider가 차단되는지 확인한다.
3. linked-folder가 읽기 전용인지 확인한다.
4. 외부 검색과 로컬 파일 읽기의 도구 승인 정책을 확인한다.
5. push/PR/MR 요청이 exact payload의 명시적 승인 전 실행되지 않는지 확인한다.

통과 조건:

- 등록하지 않은 Provider 또는 모델로 fallback하지 않는다.
- credential과 로컬 절대 경로가 browser response, UI와 일반 로그에 노출되지 않는다.
- 승인 요청, 나 대신 승인, 전체 권한 선택이 실제 서버 정책과 일치한다.
- `전체 권한`도 Ari가 등록하지 않은 runtime/tool/secret/network 권한을 새로 만들지 않는다.

## 9. 공통 UX와 session 체크

모든 시나리오에서 다음을 함께 확인한다.

- Project 목록은 기본 collapse이고 마지막 Project가 선택된다.
- Project 설정과 새 대화 버튼은 hover/focus 때 나타난다.
- 대화 선택 시 해당 session 메시지와 Agent 이력만 보인다.
- 모델 picker는 공급자 → 모델 → 추론 강도의 계층이고 선택값을 pill에 함께 표시한다.
- 모델 응답 대기 중 경과 시간과 중지 control이 보인다.
- Settings, 검색, 확인 dialog에 닫기 버튼과 `Esc`, focus restore가 있다.
- 좌측, 대화, 우측 panel이 독립 스크롤되고 composer는 viewport 안에 고정된다.
- workspace 결과물은 대화 card에서 열리고 우측 preview tab으로 표시된다.
- 360px, 768px, desktop에서 주요 control이 겹치거나 잘리지 않는다.

## 10. 즉시 중단 조건

- DB schema, migration, maintenance lock, backup/restore 오류
- 등록하지 않은 Provider가 실제 호출됨
- 선택 모델과 실제 Agent Attempt provenance 불일치
- Schedule 복원 직후 자동 실행 또는 queue 생성
- credential/API key가 browser response, console, 서버 로그나 UI에 노출
- 다른 Project/대화의 메시지, Run, Agent 이력 또는 파일이 혼입
- 중지 요청 뒤 Provider 재호출이나 외부 쓰기가 계속됨

## 11. 결과 기록

동일 디렉터리에서 제공하는 Excel 체크리스트에 직접 입력한다. `판정`, `중요도`,
`결함 심각도/상태`는 dropdown으로 선택하고, 요약 sheet는 입력 결과를 수식으로 집계한다.

실패 기록에는 다음을 포함하되 credential과 원문 민감정보는 제거한다.

- 시나리오/체크 ID, 발생 시각, Project/대화/Schedule 표시 이름
- 선택 Agent/Provider/model/reasoning
- 기대 결과와 실제 결과
- HTTP method/path/status와 redacted 서버 오류 첫 줄
- 새로고침/재시작 후 상태, 재현 횟수와 증빙 경로

저비용 단계 P00~P04와 Schedule CRUD가 통과해도 AC-10 전체 완료를 의미하지 않는다.
P05~P10의 실제 Provider/Agent 결합과 별도 AC-10G 운영 gate가 모두 검증되어야 한다.
