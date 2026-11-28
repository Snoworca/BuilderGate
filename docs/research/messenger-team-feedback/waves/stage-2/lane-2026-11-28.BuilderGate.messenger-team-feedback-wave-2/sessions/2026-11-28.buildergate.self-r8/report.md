---
run_id: 2026-11-28.buildergate.self-r8
mode: self
mode_flags: [--auto, --no-pipeline-emit, --req-filter FR-MSG-008, --base 555a892f, --head HEAD]
findings_total: 10
classified: { immediate_fix: 6, declared_limit: 0, discussion_needed: 4, rejected: 0 }
blocking_kept: 3
declared_limits: [FND-102, FND-404]
scope_widen_reasons: []
fix_iter: 1
recheck_iter: 1
regression_pass: true
test_sufficiency: not-run (stopped at round 2 NEEDS_USER)
closed_reqs_count: null
pr_responded: false
---
# 리뷰 결과: 2회차에서 NEEDS_USER 로 멈춤. 차단 3건, residual 4건 열림

## 멈춘 이유
2회차 `check_review_round` 판정이 `NEEDS_USER`(earlier-fix-majority) 다. 2회차 차단 3건 가운데 2건(FND-811, FND-813)이 1회차 수정(307acb06, e5516451)에서 생겼다. 이 멈춤은 critical gate `fix-induced-defects-majority` 라 `--auto` 로 풀 수 없다. 그래서 수정 회차와 클린 코드 라운드를 더 돌리지 않았다.

## 회차
| 회차 | 범위 | 커버리지 | 차단 | residual | 판정 |
|---|---|---|---|---|---|
| 1 | full 555a892f..4a047028, 파일 20개, hunk 119개 | 통과 | FND-801, FND-802, FND-803 | FND-804, FND-805 | CONTINUE |
| 2 | since-prev (tree 42c66ff..ce185f1), 파일 8개, hunk 27개 | 통과 | FND-811, FND-812, FND-813 | FND-804, FND-805, R-811, R-812 | NEEDS_USER |

## 1회차 수정 (해소 확인됨)
- FND-801: 끝난 요청에는 보낸 쪽이 `REQUEST_GONE` 으로 응답하고, 받는 쪽은 카드를 지운다. 잘못된 호출자에게는 계속 `INVALID_REQUEST` 를 응답한다.
- FND-802: 키 요청을 `serially` 밖에서 보낸다.
- FND-803: 상대 주소가 없으면 `PEER_RECEIVING_OFF` 로 응답하고, 화면은 상대 PC 의 스위치로 안내한다.
- 기존 단언 4곳(이 레인이 추가한 것)의 기대 코드를 `INVALID_REQUEST` 에서 `REQUEST_GONE` 으로 바꿨다. 엄격 비교는 그대로이고 키가 발급되지 않는다는 단언도 남아 있다.

## 열린 차단
- FND-811 (1회차 수정이 만듦, 계열 contact-request-lifecycle): 키 요청이 나가 있는 동안 연락처를 지우면, 키가 도착할 때 `saveAcceptedLink` 가 연락처 링크와 동의를 되살린다.
- FND-812 (이전부터 있던 결함, 같은 계열): 키 요청이 나가 있는 동안 카드를 거절해도 연락처가 된다.
- FND-813 (1회차 수정이 만듦, 계열 detached-promise-unhandled-rejection): 동의한 상대의 자동 수락 promise 에 catch 가 없어, 설정 저장이 실패하면 처리되지 않은 rejection 이 생기고 `whenIdle()` 도 reject 된다.

## 사용자 결정이 필요한 residual
- FND-804: AC-12 양보 비교가 링크 이름을 쓴다. 재현하지 못했다.
- FND-805: 받는 쪽이 대기 카드를 연락처 삭제로 지우면 보낸 쪽에 거절을 알리지 않는다. 사양에 정해지지 않은 부분이다.
- R-811: 같은 카드를 동시에 두 번 수락하면 키 요청이 두 번 나간다. 사용자에게 보이는 피해는 증명하지 못했다.
- R-812: 실패한 자동 수락이 같은 상대가 새로 보낸 카드를 덮어쓸 수 있다. 추론만 있다.

## 클린 코드
라운드를 돌지 않았다(결함 루프가 NEEDS_USER 로 끝남). 채택했지만 고치지 않은 지적은 CC-802/CC-811(거절 코드 추출 중복), CC-803(index.ts 분기 중복), CC-804(MCP 링크 판정이 두 곳)다. CC-801 은 FND-803 수정에서 해결됐고, CC-805 는 기각했다.

## 회귀 (HEAD e5516451)
- 서버: 390 pass / 0 fail / 0 skip. 서버 tsc 는 오류가 없다.
- 프런트 단위 테스트: 133 pass / 0 fail / 1 skip. skip 1건은 원래 있던 #275 다.
- 프런트 `tsc -b`: 이미 알려진 `MosaicContainer.tsx:961` 오류 하나뿐이다.
