# kiwi-srs-feasibility 보고서 — FR-DEC-024 재평가 (PW-4)

- run-id: 2026-12-18.buildergate.decision-request.v02
- target: decision-request (--req-filter FR-DEC-024 --mini --auto)
- 평가일: 2026-12-18 · 모드: live (변경 없음)
- 직전 평가: 2026-12-14.buildergate.decision-request.v01 — 72점 medium

## 판정

| 관점 | 점수 | 직전 |
|---|---|---|
| implementability | 18/30 | 19 |
| evidence_strength | 15/20 | 16 |
| dependency_health | 11/15 | 10 |
| ac_verifiability | 12/15 | 12 |
| scope_fit | 7/10 | 7 |
| product_fit | 8/10 | 8 |
| **합계** | **71 (medium)** | 72 |

차단 사유는 없다. Target 종합 판정: conditionally-ready.

## Stability

- draft → draft (유지). 호출자 지시에 따라 기본 매핑(medium → keep)을 적용했다.
- 프로젝트 정책 `.kiwi/feasibility-policy.yaml` 은 medium → evolving 이다. 이 정책을 따르면 evolving 이 된다. 두 매핑이 다르다는 점을 기록한다.
- Status 는 바꾸지 않았다(planned). update_stability 호출 0건.

## 점수를 누른 요인

1. 공유 검색 호스트 리팩터링이 아직 시작되지 않았다. 기억 검색 코드는 v01 이후 그대로다: 프로토콜에 말뭉치 id 가 없고(searchProtocol.ts:19-23), 작업자 코어는 색인 하나와 저장소 하나만 가지며(searchWorkerCore.ts:24-25, 65), 저장소 SQL 은 memory_items 에 고정되어 있고(searchStore.ts:53-85), 기억을 끄면 작업자 전체를 내린다(MemorySearch.ts:210-219).
2. Kiwi 모델 게이트가 memory.db 를 연 뒤에 memory.db 폴더 기준으로만 만들어진다(memoryFeature.ts:88-95, 108-109). 기억이 꺼져 있거나 memory.db 를 열 수 없을 때 결정 검색이 쓸 경로를 호스트로 옮겨야 한다.
3. 새로 찾은 설계 공백 두 가지.
   - Bm25Index.search 는 scope 키 목록을 받고 통계를 scope 마다 따로 센다(bm25Index.ts:85-118). 작업공간 필터 없는 검색은 모든 작업공간 키와 "작업공간 없음" 키를 열거해야 한다.
   - 색인은 scopeKey 와 updatedAt 만 가진다. status·requester·since·until 은 부분(part) 단위로 limit 만큼 자른 뒤에 걸러야 하므로, AC-1 의 요청 limit 을 채우지 못할 수 있다. 몇 개의 부분을 읽을지 정해져 있지 않다.
4. AC 공백: AC-5 는 여전히 한 문장에 여섯 동작을 담는다. AC-1 의 최종 답 요약과 발췌의 길이·형식, AC-2 의 since·until 경계 포함 여부가 정해져 있지 않다.
5. 의존: FR-DEC-022 는 구현됐고 v5 가드도 들어왔다(점수 상승 요인). FR-DEC-023 과 DR-DEC-001 AC-15(스키마 v6)는 wave-3 레인에만 있고 통합 브랜치에 병합되지 않았다.
6. 상태 경고: FR-MEM-019·020·021·023 은 implemented 인데, 공유 호스트 기준으로 고친 AC(54.agent-memory.srs.md:2007-2008, 2086, 2223, 2430)가 열려 있다. FR-DEC-024 가 draft 로 남으면 이 AC 들도 닫을 수 없다.
7. 봉인된 server/src/index.ts 를 바꿔야 하고 consumer manifest 재봉인이 필요하다(D-051).

## 구현 조건

- wave-3 레인 병합 뒤에 시작한다.
- 기억 검색 테스트(MemorySearch, MemorySearchKiwiModel, searchWorkerCore, searchWorkerHost, memorySearchKiwi)를 리팩터링 전후 모두 통과시킨다.
- FR-MEM-019 AC-8/AC-9, FR-MEM-020 AC-7, FR-MEM-021 AC-2, FR-MEM-023 AC-4 를 같은 wave 에서 닫는다.
- 결정 클라이언트는 모델 게이트의 available() 만 부르고 request() 는 부르지 않는다(AC-6).
- 부분 → 요청 결과 조립(과다 조회 또는 작업자 안 필터)과 전체 작업공간 검색 방식을 코딩 전에 정한다.
- SRS 보강은 kiwi-srs 로: AC-1 요약·발췌 형식, AC-2 경계, Trace Links 에 FR-MEM-019·FR-MEM-021 추가.
- index.ts 는 한 곳만 바꾸고, 커밋 직전 마지막으로 재봉인한 뒤 `npm run check:consumer-manifest` 를 돌린다.
- AC-5 는 이름이 다른 테스트 여러 개로 나눈다.

## 검증

- 독립 검증 서브에이전트 1회: CRITICAL 0, HIGH 0, MEDIUM 3, LOW 3 (eval_iter1.json). Normal 통과 조건 충족. 지적을 반영해 73 → 71 로 내렸다(improvement_iter1.json).
- validate_spec: 오류 0건(경고는 기존 것).
- 황금률: 이 실행은 docs/spec 를 바꾸지 않았다. 작업 트리의 55.decision-request.srs.md 변경은 이 실행 전부터 있던 wave-3 레인 기록이다.

## 다음 단계

- 마지막 wave 를 kiwi-pm 으로 돌리려면 FR-DEC-024 가 evolving 이어야 한다. 사용자가 위 조건을 받아들여 evolving 으로 올리거나, 프로젝트 정책(medium → evolving)을 적용하도록 결정해야 한다.
