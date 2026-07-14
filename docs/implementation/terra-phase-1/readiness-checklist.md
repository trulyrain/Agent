# Terra 투입 준비 체크리스트

기준일: 2026-07-14. 이 파일은 Terra 투입 전 저장소 준비 상태를 기록한다. Phase 1 구현 완료표가 아니며, 실제 기능 완료는 `acceptance-matrix.md`로 판정한다.

## 실행 패킷

- [x] 루트 `AGENTS.md`에 범위·보안·아키텍처·검증 불변조건 고정
- [x] Terra용 Phase 1 목표/비목표/데이터 결정 고정
- [x] 9개 원자적 작업 묶음과 의존 그래프 작성
- [x] acceptance matrix와 필수 E2E 시나리오 작성
- [x] 현재 dead-control 시작 register 작성
- [x] 최종 보고서 형식과 Agent/Model usage 보고 원칙 작성
- [x] 프로젝트 기본 모델을 `.codex/config.toml`의 Terra/high로 설정

## 저장소 안전

- [x] `.env*` 기본 ignore와 `.env.example`만 허용
- [x] runtime data, workspace data, test artifacts ignore
- [x] 실제 credential을 문서/소스에 재기록하지 않는 규칙
- [x] 테스트는 Demo + temp `ARI_DATA_DIR`만 사용하는 규칙
- [x] Git 기준선 tag와 Terra 전용 branch 계약 작성
- [x] `terra-handoff-baseline` tag를 이 readiness 문서가 포함된 최종 기준선 commit에 생성
- [x] `terra/phase-1` branch 생성·checkout
- [x] 기준선 commit 뒤 clean worktree 확인

## 검증 기반

- [x] 기존 typecheck/lint/unit/build 명령 존재
- [x] 통합 `npm run check` 추가·통과
- [x] Playwright/axe dev dependency와 loopback/temp-data 설정 추가
- [x] Playwright Chromium browser binary 설치
- [x] baseline E2E/axe smoke 통과 — 3 viewport, shell+critical axe 6 tests
- [x] 값 없는 secret scan 및 source/client/generated 결과 확인

## 알려진 외부 선행 조건

- [ ] 과거에 노출된 credential 서버측 폐기 — 사용자/관리자 조치 필요
- [ ] 새 credential 발급 및 OS 보안 저장소 등록 — 사용자/관리자 조치 필요
- [ ] 실제 사내 Provider capability probe — 승인된 네트워크/새 credential 필요
- [ ] production 실데이터 migration/backup 승인 — 실제 데이터 생성 뒤 필요

위 네 항목은 Terra 코드 작업 전에 credential을 사용하라는 의미가 아니다. Terra는 Demo 모드로 Phase 1을 구현하고, 이 항목을 Phase 0/production readiness의 미완료 선행 조건으로 보고한다.

## 기준선 결과

준비 담당자가 최종 handoff commit 전에 아래를 채운다.

| 확인 | 결과 | 비고 |
| --- | --- | --- |
| `npm run typecheck` | PASS | 최종 `npm run check`에 포함 |
| `npm run lint` | PASS | 최종 `npm run check`에 포함 |
| `npm test` | PASS | 6 files, 36 tests |
| `npm run build` | PASS | Next.js production build, 11 routes |
| `npm run test:e2e` | PASS | desktop/tablet/mobile, 6 tests; critical axe 0 |
| secret scan | PASS | 노출 credential/사내 endpoint source·generated reference 0; client bundle candidate 0. 테스트용 redaction fixture 2 files만 별도 확인 |
| Git baseline | PASS | branch `terra/phase-1`, tag `terra-handoff-baseline`; hash는 `git rev-parse terra-handoff-baseline`으로 확인 |

Terra는 이 결과를 신뢰만 하지 말고 P1-00에서 다시 실행한다.

## 알려진 dependency audit 항목

`npm audit --omit=dev`는 현재 Next.js가 포함한 PostCSS에 대해 moderate advisory 2건을 보고했다. npm이 제안한 자동 해결은 breaking downgrade이므로 `npm audit fix --force`를 실행하지 않았다. Terra는 Phase 1에서 임의 override나 downgrade를 적용하지 말고, Next.js가 호환되는 patched dependency를 제공하는지 확인한 뒤 별도 검토 가능한 변경으로 처리한다.

현재 baseline axe smoke는 **critical** 위반 0만 검증한다. Phase 1 완료 게이트는 `acceptance-matrix.md`대로 critical과 serious 모두 0이어야 한다.
