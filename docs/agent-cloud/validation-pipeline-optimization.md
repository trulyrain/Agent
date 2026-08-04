# Ari 검증 파이프라인 최적화

기준일: 2026-08-04

## 목적

보안과 최종 acceptance 범위를 줄이지 않고 개발 중 반복되는 전체 컴파일, 생성물
lint와 Next production build를 제거한다. `npm run check`는 최종 게이트로 그대로
유지하고 빠른 경로는 로컬 개발 피드백에만 사용한다.

## 적용 사항

- ESLint에서 `.ari-build`, `.cache`, 임시 브라우저 디렉터리를 제외하고 content
  cache를 사용한다.
- Agent Host TypeScript build에 `.ari-build/agent-host.tsbuildinfo` 증분 정보를
  사용한다.
- App typecheck 입력을 `src`, `tests`, 루트 config와 Next 생성 type으로 한정한다.
- `test:changed`는 tracked 변경과 untracked `src` TypeScript 입력을 합쳐 Vitest
  `related`를 실행한다. 관련 파일 삭제, package/lockfile 또는 Vitest config 변경은
  전체 test로 승격한다. Playwright E2E, 문서와 스타일만 바뀌면 Vitest를 생략한다.
- 성공한 변경 테스트는 파일 내용, Vitest config, lockfile과 실행 스크립트의
  SHA-256 fingerprint로 로컬 캐시한다. 실패 결과와 CI 결과는 캐시하지 않는다.
- `check:fast`는 단계별 wall time과 성공 여부를 machine-readable JSON으로 남긴다.
- 최종 `check`는 `lint:full`을 사용해 로컬 lint cache와 무관하게 전체 파일을
  다시 검사한다.
- `test:e2e:fast`는 준비된 production build만 사용한다. build marker보다 source,
  E2E, package 또는 config가 새로우면 실행 전에 거절한다.
- Windows의 SQLite migration/restart test가 4-worker에서 디스크 잠금과 30초
  false timeout을 만들 수 있어 Vitest 기본 gate를 2-worker/60초로 안정화했다.
  test file이나 acceptance 범위는 줄이지 않는다.

## 측정 결과

AC-07C 변경 33개 파일 기준 첫 실행은 넓은 공통 protocol 변경으로 관련 test가
95개 파일까지 확장됐다.

| 항목 | 최적화 초기 cold | 최종 구현 full 승격 | 동일 내용 warm |
|---|---:|---:|---:|
| secret scan | 12.3초 | 1.3초 | 1.3초 |
| app typecheck | 42.3초 | 7.9초 | 8.3초 |
| Agent Host build | 13.9초 | 4.5초 | 4.2초 |
| lint | 137.9초 | 7.6초 | 6.3초 |
| changed/full tests | 151.5초 | 142.3초 | 0.9초 |
| `check:fast` 전체 | 357.9초 | 163.1초 | 19.4초 |

동일 변경 반복 검증은 최초 관측치 대비 약 95% 단축됐다. package 변경으로 전체
승격된 실행은 157개 통과/1개 의도된 skip test file, 1,206개 통과/1개 skip test를
실제로 실행했다.
Agent Host build는 이전 관측치 약 90초에서 4~5초 수준으로 줄었다.

AC-07C UI 3 viewport는 기존 config에서 production build를 포함해 176.7초가
걸렸다. 분리 후 prepare build는 124.4초이고 동일 build를 사용하는 빠른 E2E는
shell wall 60.8초, Playwright 자체 26.6초였다. UI 시나리오 반복 실행에서는 약
66% 단축됐다.

AC-10D 기준 전체 suite는 2-worker/60초에서 200개 test file 중 199개 통과·1개
의도된 skip, 1,371개 통과·3개 skip으로 완료됐다. 동일 변경을 4-worker/30초로
실행했을 때 발생한 SQLite migration/restart 4건 timeout은 해당 파일을 직렬로
재실행한 56건 모두 통과해 기능 회귀가 아닌 자원 경합으로 확인했다.

## 사용법

```powershell
# 작은 구현 묶음 뒤
npm run check:fast

# 성공 캐시를 무시하고 변경 연관 test 재실행
npm run test:changed:force

# UI 변경 뒤 build를 한 번 준비
npm run test:e2e:prepare

# 같은 build로 특정 시나리오를 반복
npm run test:e2e:fast -- tests/e2e/remote-access-settings.spec.ts

# desktop 단일 smoke
npm run test:e2e:smoke -- tests/e2e/remote-access-settings.spec.ts

# 커밋/단계 완료 전 최종 게이트
npm run check
```

## 안전 경계

- `check:fast`와 성공 캐시는 `npm run check` 완료 증거가 아니다.
- secret scan은 빠른 경로에서도 매번 실행한다.
- source 내용, test config, lockfile 또는 cache script가 바뀌면 test cache를
  무효화한다.
- stale Next build로 E2E를 통과시키지 않는다.
- Windows Broker, 실제 Provider, process orphan, restart와 외부 Forge canary는
  빠른 경로에서 생략하고 해당 acceptance 단계에서 별도로 실행한다.
