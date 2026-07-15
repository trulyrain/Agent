# Ari ↔ ChatGPT Web 기능 동등성 감사

> 기준일: 2026-07-15
> 비교 대상: 현재 ChatGPT Web의 `Chat`과 `Work` 개인 사용자 경험  
> 목적: 상표나 픽셀을 복제하는 것이 아니라 정보구조, 핵심 기능, 상태 전이와 안전 제어를 빠짐없이 구현한다.

## 1. 감사 결론

Ari는 Main Agent, 하위 Agent 실행, 모델 라우팅, Provider 진단, 사용량 원장과 재시작 안전성에 더해 Phase 1의 Project/Thread 관리, 검색, Settings, Temporary Chat과 접근성까지 갖춘 **작동하는 오케스트레이션 MVP**다. ChatGPT Web과의 전체 기능 동등성은 아직 진행 중이지만 보이는 dead control과 기본 관리 격차는 해소했다.

가장 큰 차이는 다음과 같다.

- 검색, 보관함, 설정과 `…` 메뉴는 실제 동작한다. 활동·첨부처럼 후속 단계인 control은 이유와 목표 Phase가 표시된 disabled 상태다.
- Chat의 기본 조작인 스트리밍, 중지, 편집, 재생성, 분기, 복사, 피드백과 공유가 없다.
- Project가 단순 분류 폴더에 가깝고 Instructions, Sources, 파일, Memory 경계와 관리 기능이 없다.
- Work 계획 수정·거절은 가능하지만 입력 자료 수집, 실행 중 질문·방향 전환, action별 승인과 완성 산출물 편집은 없다.
- Settings와 Temporary Chat은 구현됐다. Memory, Library, Web Search, Deep Research, Plugins/Apps, Scheduled Tasks는 아직 없다.

따라서 인프라 확장보다 먼저 **상호작용 무결성 → Settings/CRUD → Chat → Project/Memory/Files → Work 산출물 → Search/Plugins → Scheduled Tasks** 순서로 보완해야 한다.

## 2. 조사 범위와 판정 기준

감사는 다음 근거를 함께 사용했다.

1. `chatgpt.com` 비로그인 Web 화면에서 새 채팅, 검색, 이미지, 앱, 심층 리서치, 모델 선택기, 첨부, 받아쓰기, Voice, 일반/데이터 제어 설정을 직접 확인했다.
2. 로그인이나 플랜이 필요한 기능은 OpenAI 공식 도움말과 2026-07-09 이후 릴리스 노트로 확인했다.
3. Ari의 React UI, Route Handler, 타입, 저장소와 오케스트레이터 코드를 대조했다.

상태 표시는 다음과 같다.

| 상태 | 의미 |
| --- | --- |
| 완료 | 사용자 흐름과 서버 동작이 연결되고 검증됨 |
| 부분 | 기반 타입·서버·UI 중 일부만 있거나 핵심 조작이 빠짐 |
| 미구현 | 사용자 기능과 서버 흐름이 없음 |
| 대체 | 로컬 개인용 제품에 맞는 동등 기능으로 치환 |
| 제외 | 현재 제품 목표와 맞지 않거나 공식 제품에서 종료 중 |

## 3. 최신 ChatGPT Web 기준선

2026-07-09부터 ChatGPT의 핵심 경험은 다음처럼 구분된다.

- **Chat:** 질문, 검색, 브레인스토밍과 빠른 대화
- **Work:** 장시간 연구·분석, 연결된 앱과 파일 사용, 문서·스프레드시트·프레젠테이션·보고서·Site 같은 완성 산출물 제작
- **Codex:** 소프트웨어 개발 전용이며 현재 Web 선택 모드가 아니라 데스크톱 중심

Work의 핵심 상태 전이는 `자료·제약 수집 → 계획 작성/질문 → 계획 수정 또는 승인 → 실행 → 진행 추적/중간 개입 → 중요 행위 승인 → 산출물 검토/수정`이다.

## 4. 화면·기능 비교표

| 영역 | ChatGPT Web 기준 | Ari 현재 | 상태 | 목표 단계 |
| --- | --- | --- | --- | --- |
| 전역 셸 | 새 채팅, 검색, Projects, Library/Images, Scheduled, Sites, Plugins, 최근 항목, Settings | 새 작업, 실제 검색/보관함/Settings, Project별 최근 대화; 후속 기능은 disabled-with-reason | 부분 | 3, 5, 6 |
| Chat/Work 전환 | 대화 또는 프로젝트에서 모드 선택 | 구현됨 | 완료 | 유지 |
| 모델 선택 | Auto와 직접 모델/추론 수준 선택, 요청별 override | Provider별 모델과 지원되는 추론 강도 선택, 자동 routing profile | 부분 | 2 |
| Composer | 첨부, Library, 도구, 앱/Plugin, 받아쓰기, Voice, send/stop | 텍스트 입력만 실제 동작; 첨부 버튼은 장식, stop 불가 | 부분 | 1, 2, 3, 5 |
| 대화 검색 | 제목·본문·보관 대화 전체검색, 단축키와 결과 이동 | 제목·본문, Project/status/mode filter, Ctrl/Cmd+K와 keyboard 결과 이동 | 완료 | 유지 |
| 대화 관리 | rename, pin, archive, delete, move to project | UI/API/E2E로 구현 | 완료 | 유지 |
| 메시지 조작 | 사용자 메시지 편집, 응답 retry, 모델 변경 retry, branch | 없음 | 미구현 | 2 |
| 응답 액션 | copy, feedback, share, source/citation, 필요 시 read aloud | 없음 | 미구현 | 2 |
| 렌더링 | Markdown, 표, 수식, 코드 block, writing block, preview | 일반 텍스트 `div` | 미구현 | 2, 3 |
| 스트리밍 | token/event streaming, 중지, reconnect | 완료 응답 대기와 Work polling | 미구현 | 2 |
| Temporary Chat | 이력·Memory·학습에서 분리된 임시 대화 | 일반 history/search/export 제외, close/expiry purge | 완료 | 유지 |
| Project 기본 | 이름, 아이콘/색상, 전용 홈, rename/delete | 생성/선택/rename/pin/archive/delete/export; 아이콘·색상·전용 홈은 후속 | 부분 | 3 |
| Project 지식 | Instructions, Sources, 파일/링크/저장 응답 | 타입에는 instructions가 있으나 prompt에 적용되지 않음 | 미구현 | 3 |
| Project Memory | default 또는 project-only memory 경계 | 없음 | 미구현 | 3 |
| 대화 이동/분기 | 프로젝트로 이동·제거, project 내 branch/pin | 이동·제거·pin 완료; branch 미구현 | 부분 | 2, 3 |
| 파일 첨부 | drag/drop/paste, 업로드 상태, preview, 삭제 | 버튼만 존재 | 미구현 | 3 |
| Library/Storage | 파일 검색·필터·재사용·다운로드·삭제·복원·용량 | 없음 | 미구현 | 3 |
| 이미지 | 입력, 생성, 편집, 이미지 목록 | 없음 | 미구현 | 7 |
| Voice | 받아쓰기, 실시간 음성, 음성·언어 설정 | 없음 | 미구현 | 7 |
| Web Search | 최신 정보 검색, 인라인 인용, Sources 패널 | 없음 | 미구현 | 5 |
| Deep Research | 소스 선택, 계획 수정, 진행 개입, 인용 보고서 | 일반 Work만 존재 | 미구현 | 5 |
| Work 계획 | 질문, 계획 제안, 사용자 수정·승인 | 계획 제안·수정·거절·승인 완료; 계획 전 질문은 미구현 | 부분 | 4 |
| Work 제어 | pause/cancel, steer, 질문 응답, retry/replan/resume | 실행 cancel만; steer/replan/resume 없음 | 부분 | 4 |
| Action 승인 | 상세 preview와 범위, deny/once/persistent 정책 | Run 전체 승인만 존재 | 미구현 | 4, 7 |
| Task 관측 | 단계·로그·결과·오류·모델·시도·dependency | 제목·설명·Agent·status만 표시 | 부분 | 4 |
| 산출물 | 문서, sheet, slide, report, Site의 preview/edit/version/download | 최종 텍스트만 | 미구현 | 3, 4 |
| Plugins/Apps | Directory, 연결, OAuth, sync, read/write action, 권한 | Provider adapter만 존재 | 미구현 | 5, 7 |
| 재사용 Agent | Agent/GPT builder, instructions, files, model, tools, test/version | 내부 고정 역할만 존재 | 미구현 | 4 |
| Scheduled | 전용 화면, one-off/repeat/monitor, pause/resume/edit/delete | 없음 | 미구현 | 6 |
| 알림 | 완료/승인/실패, browser/desktop, timezone/quiet hours | 없음 | 미구현 | 6 |
| 사용량 | 플랜/도구 사용량과 제한 안내 | 전체·Provider별 token/예상 비용 | 부분 | 1, 6 |
| 공유/내보내기 | 응답·대화 공유, 보고서/파일 다운로드, data export | Project/Thread JSON·Markdown export/import; 공유 링크 없음 | 부분 | 3, 8 |
| 접근성 | 키보드, focus, ARIA, 반응형, theme/contrast | dialog/menu/search focus, 360/768/desktop, axe critical/serious 0 | 완료(Phase 1 범위) | 유지 |

## 5. 현재 UI에서 즉시 바로잡을 항목

2026-07-15 Phase 1에서 다음 기준선 항목을 모두 실제 동작, disabled-with-reason 또는 오해 없는 문구로 닫았다.

- `활동`, `보관함`, `설정`
- 상단 프로젝트 picker와 프로젝트 `…`
- 대화 `…`
- 첨부 `+`와 `파일`
- 검색 입력, `ESC` 힌트와 새 작업 단축키
- 응답 생성 중 stop 아이콘
- `외부 변경은 별도 승인` 문구
- `첨부 자료 요약` 스타터
- 실제 route와 무관하게 항상 보이는 `로컬 우선`

원칙은 단순하다. **보이는 control은 동작하거나, 이유가 설명된 disabled 상태여야 한다.**

## 6. Settings 목표 정보구조

ChatGPT의 설정을 그대로 복사하지 않고, 로컬·다중 Provider 개인비서에 필요한 동등 제어를 다음처럼 구성한다.

| 탭 | Ari에서 제공할 설정 |
| --- | --- |
| General | theme, accent, UI 언어, timezone, 날짜/숫자 형식, 기본 시작 화면, 단축키 |
| Accessibility | 글자 크기, 고대비, reduce motion, focus 표시, 키보드 단축키 안내 |
| Providers & Models | endpoint/credential 연결, model discovery, capability, 진단, 기본/직접 모델, reasoning 수준 |
| Routing & Privacy | Auto/Local-first/Fast/Deep profile, 역할별 route, fallback, sensitivity, local-only와 network egress |
| Agents & Tools | Agent/Skill 목록, 활성화, 모델·도구·데이터 범위, preview/test, 버전 |
| Personalization | 로컬 프로필, 응답 style, global custom instructions, customization on/off |
| Memory | saved memory, chat-history reference, memory source, project-only 정책, 조회·수정·삭제 |
| Apps & Plugins | Plugin/connector 목록, OAuth/MCP, scope, sync, 연결 해제, 앱별 승인 정책 |
| Notifications | 완료·실패·승인·Scheduled 알림, browser/desktop, timezone, quiet hours |
| Usage & Budgets | Provider/모델/Agent/프로젝트/Run별 token·비용, 기간 필터, 경보와 hard stop |
| Data Controls | Temporary Chat, 보존기간, archive/delete all, export/import, telemetry, 파생 데이터 삭제 |
| Storage | Library, 데이터 위치, 용량, cache, backup/restore, checksum |
| Security | secret store/rotation, 승인 기본값, 감사 로그, Lockdown, sandbox 상태 |
| Advanced | workspace root, 동시성, timeout/retry, background service, diagnostics |
| About | 버전, 업데이트, 오픈소스 고지, 진단 정보 |

ChatGPT의 Subscription/Billing은 Ari에서 **Provider별 요금·사용량·예산**으로 대체한다. 개인 PC 단계에서 조직 RBAC, SSO, 청구서와 parental controls는 구현하지 않는다.

## 7. Project 설정 목표

각 Project에는 별도 설정 화면이 필요하다.

- 이름, 설명, 아이콘, 색상, archive/delete
- Project instructions와 global instructions의 우선순위 표시
- Sources: 파일, 링크, 저장한 응답과 연결된 App
- default/project-only/no-memory 정책
- sensitivity와 local-only 고정 여부
- 허용 모델·도구·App과 외부 action 승인 기본값
- Project 예산과 알림
- 대화 검색, 이동, 제거, pin과 export

지침 우선순위는 `안전·관리자 정책 → Agent/Skill 규칙 → Project instructions → Thread/Run 지침 → 현재 사용자 요청`으로 명시한다.

## 8. Work 동등성의 완료 기준

Ari Work는 단순히 여러 모델을 호출하는 기능이 아니라 다음 사용자 경험을 만족해야 한다.

1. 목표, 입력 자료, 제약, 원하는 산출물과 검토 기준을 받는다.
2. 부족한 정보가 있으면 계획 전에 질문한다.
3. 계획을 제시하고 사용자가 수정·거절·승인할 수 있다.
4. 실행 중에도 사용자가 질문에 답하거나 방향을 바꿀 수 있다.
5. 외부 변경은 action 단위 preview/diff와 승인 범위를 보여준다.
6. Task별 진행, 결과, 오류, 근거, 모델, 시도와 비용을 확인할 수 있다.
7. 문서·표·프레젠테이션·보고서·로컬 Site를 Artifact로 저장하고 preview/edit/version/download할 수 있다.
8. 중단·재시작 후 안전한 Task는 재개하고, 불확실한 부작용은 확인을 요청한다.
9. 최종 결과는 source provenance와 검증 상태를 포함한다.

## 9. 구현 대상에서 제외하거나 대체할 항목

| 항목 | 결정 | 이유 |
| --- | --- | --- |
| ChatGPT 상표·브랜드 자산·픽셀 복제 | 제외 | 기능·정보구조 parity가 목표 |
| ChatGPT/Gemini 소비자 Web session 재사용 | 제외 | 비공식 호출과 보안 위험 방지 |
| Codex Web 모드 | 제외 | 공식적으로 Web 선택 모드가 아님; Ari의 coder specialist로 유지 |
| Group chats | 제외 | 공식 제품에서 종료 절차 |
| Pulse | 제외 | Scheduled Tasks로 대체 중 |
| 이전 App Directory | 제외 | Plugin Directory와 Apps 설정 기준으로 설계 |
| Canvas 중심 아키텍처 | 대체 | writing/code blocks와 범용 Artifact editor를 우선 |
| Billing/Subscription | 대체 | Provider·모델별 비용/예산 화면 |
| 공개 공유 링크/공동 편집 | 후순위 | 인증·TLS·접근제어가 필요한 다중 사용자 범위 |
| 조직 RBAC/SSO/Compliance | 후순위 | 현재 목표는 단일 PC·단일 사용자 |

## 10. 릴리스 게이트

각 단계는 기능 목록이 아니라 다음 증거를 충족해야 완료된다.

- dead control 0개
- UI 문구와 실제 backend capability 일치
- keyboard-only 주요 흐름과 focus 복원 통과
- 360px, 768px, desktop viewport에서 핵심 기능 사용 가능
- destructive action에 명확한 preview/confirm/rollback 설명
- Chat, Work, CRUD, streaming, approval, file 핵심 E2E 통과
- 오류·재시작·Provider 실패 시 데이터와 상태가 일관됨
- 사용량·route·승인 결정이 비밀 없이 감사 가능
- 민감 데이터가 local-only guard를 우회하지 못함

## 11. 공식 기준 자료

- [ChatGPT Work and Codex](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex)
- [ChatGPT Work](https://openai.com/chatgpt-work/)
- [ChatGPT release notes](https://help.openai.com/en/articles/6825453-chatgpt-release-notes)
- [Projects in ChatGPT](https://help.openai.com/en/articles/10169521-using-projects-in-chatgpt)
- [ChatGPT capabilities](https://help.openai.com/en/articles/9260256-chatgpt-capabilities-overview)
- [Memory FAQ](https://help.openai.com/en/articles/8590148-memory-faq)
- [Data Controls FAQ](https://help.openai.com/en/articles/7730893-data-controls-faq)
- [File storage and Library](https://help.openai.com/en/articles/20001052-file-storage-and-library-in-chatgpt)
- [Deep research](https://help.openai.com/en/articles/10500283-deep-research-in-chatgpt)
- [Apps in ChatGPT](https://help.openai.com/en/articles/11487775-connectors-in-chatgpt)
- [Scheduled Tasks](https://help.openai.com/en/articles/10291617-tasks-in-chatgpt)
- [Voice Mode](https://help.openai.com/en/articles/8400625-voice-mode)
- [Chat archive and delete](https://help.openai.com/en/articles/8809935-how-to-delete-and-archive-chats-in-chatgpt)
- [MFA and session security](https://help.openai.com/en/articles/7967234-enabling-or-disabling-multi-factor-authentication-mfa)

이 기준선은 빠르게 변하는 외부 제품을 비교한 문서다. 구현 단계가 끝날 때마다 기준일, 공식 근거, 상태와 제외 결정을 다시 검토한다.
