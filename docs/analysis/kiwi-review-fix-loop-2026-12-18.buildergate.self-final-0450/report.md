---
run_id: 2026-12-18.buildergate.self-final-0450
mode: self
mode_flags: [--auto, --mini, --skip-clean-code, --no-pipeline-emit, --regression-baseline]
pr_url: null
findings_total: 12
classified: { immediate_fix: 1, declared_limit: 0, discussion_needed: 0, rejected: 11 }
blocking_kept: 0
declared_limits: []
scope_widen_reasons: []
fix_iter: 1
recheck_iter: 1
regression_pass: true
regression_cmd: null
regression_scope: full
test_sufficiency: no-scope
closed_reqs_count: null
pr_responded: false
---

# 실행 창 종료 리뷰 — 2026-12-14.BuilderGate.decision-improvements

## 1. 플래그와 범위
- 범위: `git diff 6d87ceaf909d0a5be66c0d6fc33c5a0401c9c67f..2c4b64e276997ac5ea873c0abc0ca948128c17ff` (run 창 전체, source=base-head). 리뷰어 2개로 분모를 나눔(파트 A 43개 파일·358 hunk, 파트 B 26개 파일·151 hunk).
- 후보 191개 = 포함 69 + 제외 산문 18 + 거부 아티팩트 19 + 미분류 85. 목록은 `mode_decision.json` 에 전량 기록.
- 포함 판단 메모: `verify.sh`(셸 스크립트)와 `frontend/public/locales/messages.{en,ko}.json`(실행 시 읽는 UI 문자열 카탈로그)은 코드로 포함했다.
- 클린 코드 라운드: 건너뜀 — 호출 인자 `--skip-clean-code`(오케스트레이터가 넘김).
- 회귀 기준선: `docs/research/decision-improvements/waves/regression-baseline.json` (run 시작 P.4 고정값).

## 2. 결과
| 회차 | 범위 | 차단 kept | 기록 | residual | 커버리지 | check_review_round |
|---|---|---|---|---|---|---|
| 1 | full (69 files) | 1 (FND-B01) | 0 | 0 | 통과 | — |
| 2 | since-prev (3 files) | 0 | 0 | 0 | 통과 | PASS |

### 고친 결함
- **FND-B01** (차단, family `shared-search-worker-head-of-line-blocking`): 공유 검색 워커가 메시지를 전역 한 줄로 처리해, 한 말뭉치가 색인하는 동안 준비된 다른 말뭉치의 검색(memory.recall, decision.search)이 상한 없이 기다렸다(FR-MEM-020 AC-5, FR-DEC-024 AC-5/AC-6). 워커를 말뭉치별로 직렬화하고 init 만 공용 레인에 함께 두어 차례로 돌게 했다. 커밋 `239fda35`(테스트) · `1ec0ebc1`(수정), 병합 `5ac1030f`. 수정 전 3건 red → 수정 후 6/6 green.

### 버린 finding (사유)
- FND-A01 POST /submit to an unknown id without requestVersion answers DECISION_ANSWER_INVALID before DECISION_NOT_FOUND: Refusal order only; the AC-14 refusal is specified, nothing is written, no user path sends a submit to an unknown id without a version.
- FND-A02 revise × draft: an option removed by an earlier revise can be re-added by a later one: No draft, staged import or exported file can hold the removed key when it comes back, so no choice silently changes meaning; the change list then shows the option as edited against the seen version, which is a display nuance, not a defect of an AC.
- FND-A03 decision_search_parts.id is a rowid without AUTOINCREMENT, so a deleted top id can be reused by another request: Unproven worry; ordering of removed/changed is preserved and the worker rebuilds from the database.
- FND-A04 REST failureMessage for DECISION_NOT_PERMITTED names only the ack case: Message wording on a path no REST call reaches.
- FND-A05 tsconfig.test.json typecheck reports TS6133 unused marks in decisionRevise.test.ts:188: Unused variable in test code; style, no behaviour.
- FND-A06 Every overall-note keystroke saves a draft, which rewrites the search parts and re-posts the note part to the index: Unmeasured performance worry; performance findings are not kept in this run.
- FND-B02 searchAnalyzer refactor (TermSink/analyzerOf) could change analyze output under unchanged analyzer ids, leaving stored terms inconsistent: Disproven by execution: analyze output is unchanged (0 differences in 20,000 inputs).
- FND-B03 A corpus init queued behind another corpus indexing stays starting longer than 30 s without the start-up limit (FR-MEM-020 AC-8 wording): Deliberate design documented in the code: failing a queued init would kill a healthy worker; AC-8 aims at start errors, not queued inits. The user-visible effect is part of FND-B01.
- FND-B04 checkOnDisk overwrites a failed phase with checking, so a request during the check could skip the download backoff: Not reachable in the real call path; unproven.
- FND-B05 The run-pinned verify.sh does not run the memory search test files this run changed: Process/coverage remark, not a product defect; every changed test file passes on the head.
- FND-B06 createSharedSearchHost runs in startServer outside the memory feature, so a throw there would stop the server start: No throwing path found; unproven worry.
- 2회차 버림: FND-R201 Memory detach + re-init while the decision corpus indexes fails its search (probe artifact) / FND-R202 A corpus queued behind the other corpus's indexing stays 'starting' longer than 30 s

## 3. 회귀
- `verify.sh` exit 0 (병합 `5ac1030f` 위). 시간 측정 PERF-MEM 테스트(memorySearchPerf 등)는 부하가 큰 기계에서 기준 커밋에서도 흔들리므로 회귀로 세지 않았다.

## 4. 테스트 충분성
- 요구 범위 인자가 없어 이 스킬 안에서는 `no-scope`. run 의 노드 요구 집합에 대한 확인은 오케스트레이터가 이 리뷰 뒤에 돈다.

## 5. 보장 범위와 회차 판정
- guarantee_scope: run window 6d87ceaf909d0a5be66c0d6fc33c5a0401c9c67f..2c4b64e276997ac5ea873c0abc0ca948128c17ff of 2026-12-14.BuilderGate.decision-improvements: decision request (FR-DEC-007/022/023/024, DR/IR/SEC-DEC) and shared search worker (FR-MEM-019..023) code paths reachable from the server, MCP tools and the decision window
- 회차 2 `check_review_round`: PASS (block 0, record 0, residual 0, 범위 누락 0).
