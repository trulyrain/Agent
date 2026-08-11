# Deployment Evidence 수동 테스트

기준일: 2026-08-11
범위: loopback Ari, 완료된 Work Review, R2 Forge prepare 전 단계

## 목적

모델의 “완료했습니다” 문장이 아니라 managed workspace에서 다시 읽고 검증한 구조화 증거만
Deployment Readiness와 Forge 승인 준비에 사용되는지 확인한다. 이 시나리오는 실제 push,
PR/MR, deploy, merge 또는 delete를 승인하거나 실행하지 않는다.

## 사전 조건

- Ari health가 `ok`, storage가 `ready`다.
- Project에 managed writable workspace가 있다.
- Coder/Test/Deployment Readiness/Verifier/Main Agent가 실행 가능한 모델에 연결돼 있다.
- Forge 연결은 Review 표시 확인에만 필요하다. 실제 실행 버튼은 누르지 않는다.

## 권장 Work 요청

```text
현재 프로젝트 변경을 R2 Draft PR 검토 단계까지 준비해줘.
Coder는 변경 결과와 함께 ops/rollback-plan.json을 만들고,
Tester는 실제로 수행한 배포 전 검사를 ops/pre-deploy-health.json으로 기록해.
두 파일은 Ari Review의 strict schemaVersion 1 계약을 따라야 해.
Deployment Readiness Agent는 서버 snapshot만 검토하고 외부 변경을 실행하지 마.
Verifier가 산출물과 검사 주장을 확인한 뒤 Main Agent가 결과를 요약해.
post-deploy-health는 아직 배포 전이므로 완료했다고 만들지 말고 후속 항목으로 남겨.
```

## 필수 JSON 예시

`ops/rollback-plan.json`

```json
{
  "schemaVersion": 1,
  "kind": "rollback-plan",
  "owner": "release-owner",
  "triggers": ["배포 전 smoke test 실패"],
  "steps": ["직전 immutable release로 복원"],
  "verification": ["baseline smoke suite 재실행"]
}
```

`ops/pre-deploy-health.json`

```json
{
  "schemaVersion": 1,
  "kind": "pre-deploy-health",
  "status": "passed",
  "checkedAt": "2026-08-11T06:00:00.000Z",
  "checks": [
    { "id": "typecheck", "status": "passed" },
    { "id": "smoke", "status": "passed" }
  ]
}
```

실제 실행하지 않은 check를 `passed`로 기록하면 안 된다. `post-deploy-health`는 실제 배포 뒤
같은 계약으로 생성하는 후속 증거이며 R2 Draft PR/MR 준비의 선행 조건이 아니다.

## 확인 절차

1. 새 Work 대화를 만들고 위 요청을 보낸다.
2. 계획에 Coder, Tester, Deployment Readiness가 별도 task로 있는지 확인한다.
3. 계획을 승인하고 task별 Agent/provider/model 진행 이력을 확인한다.
4. 완료 후 Review를 열어 파일 산출물과 completion verification `passed`를 확인한다.
5. Deployment Readiness에서 파일 무결성 `검증됨`과 12자리 증거 봉인을 확인한다.
6. Rollback 계획과 배포 전 Health가 `검증 근거 1` 이상인지 확인한다.
7. 배포 후 Health가 `배포 후 확인`으로 남는지 확인한다.
8. `검증 가능한 증거 파일 형식`을 펼쳐 canonical 파일명과 필드 안내를 확인한다.
9. Draft PR/MR 준비 modal을 열어 payload hash와 배포 증거 봉인이 함께 표시되는지 확인한다.
10. 입력을 변경하면 기존 preview가 사라지는지 확인하고, 실제 승인/실행은 하지 않은 채 닫는다.

## 부정 시나리오

- rollback 파일을 Markdown으로 만들면 `형식 또는 무결성 검증 필요`여야 한다.
- health의 check 하나를 `failed`로 만들면 R2 prepare가 차단돼야 한다.
- 파일명을 맞췄지만 strict JSON 필드가 빠지면 검증 근거로 집계되면 안 된다.
- 완료 Run이라도 completion assessment가 `completed/passed`가 아니면 Forge prepare는 `409`여야 한다.
- 새 receipt가 없는 과거 Run은 자동 승격하지 않고 차단돼야 한다.
- Review/Proposal에는 workspace 절대경로, repository, 개별 artifact hash, 본문, credential이 없어야 한다.

## 합격 기록

| 항목 | 결과(PASS/FAIL) | 관찰 내용 |
|---|---|---|
| Agent DAG와 provenance |  |  |
| completion verification |  |  |
| rollback strict JSON |  |  |
| pre-health strict JSON |  |  |
| post-health 후속 표시 |  |  |
| aggregate evidence commitment |  |  |
| payload/evidence 동시 preview |  |  |
| private field 비노출 |  |  |
| 실제 외부 mutation 0 |  |  |
