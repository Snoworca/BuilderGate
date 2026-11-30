---
run_id: 2026-11-28.buildergate.self-r9
mode: self
mode_flags: [--auto, --no-pipeline-emit, --req-filter FR-MSG-008, --base 555a892f, --head HEAD]
findings_total: 4
classified: { immediate_fix: 2, declared_limit: 0, discussion_needed: 1, rejected: 1 }
blocking_kept: 2
declared_limits: [FND-102, FND-404, FND-804, R-812]
scope_widen_reasons: []
fix_iter: 0
recheck_iter: 0
regression_pass: true
test_sufficiency: not-run (host: one round then stop)
closed_reqs_count: null
pr_responded: false
---
# 리뷰 결과: 호스트 지시대로 1회차 뒤 멈춤. 차단 2건, residual 1건 열림

## 범위와 판정
- 범위: 555a892f..99963543 전체, 파일 20개, 서로 다른 hunk 128개. 커버리지 대조를 통과했다.
- `check_review_round`: `NEEDS_USER` (round-cap 1, 호스트 지시). 차단 2, 기록 0, 앞 회차 수정이 만든 차단 0, residual 1.
- 클린 코드 라운드: 돌지 않았다(호스트 지시: 1회차만).

## 열린 차단 (계열 contact-request-lifecycle, family_action single-rule)
- FND-901 (`contacts.ts` 975-987, 1164-1181, 08c136a6 에서 들어옴): 동의해 둔 상대의 자동 수락이 체인에 줄 서 있거나 시작되기 전에 `removeContact` 가 오면 수락 시도는 취소 표시가 된다. 그런데 `fetchKeyAndSave` 는 키를 요청하기 전에 `attempt.cancelled` 를 확인하지 않는다. 그래서 수신 측이 더는 수락하지 않는데도 키를 요청하고, 송신 측은 키를 발급한 뒤 연락처로 표시한다. 키 요청이 실패하면 거절이 가지 않아 키가 남는다. AC-10 위반이다. 재현은 `r9_review1.test.ts` FND-901 이다(키 요청 1건, 기대 0건).
- FND-902 (`contacts.ts` 992-1017, 1025-1036, 1104-1123, 1157-1186): 동의한 상대의 자동 수락이 성공해도 같은 상대가 전에 보낸 카드가 남는다. `saveAcceptedLink` 가 이번 요청 객체만 지우기 때문이다. 남은 카드를 거절하면 송신 측의 `revokeUnusedRequestKey` 가 수신 측이 방금 연락처 링크에 저장한 키를 회수한다. 실제 경로: alice 가 bob 을 지움 → bob 이 alice 의 주소 요청을 수락해 동의 → alice 가 bob 을 다시 추가. 재현은 `r9_review1.test.ts` FND-902 / FND-902b 다.
- 분류기 권고(single-rule): "요청이 아직 열려 있는가"를 판단하는 곳을 하나로 둔다. 키 요청 전과 저장 시점 모두에서 취소 여부를 확인하고, 노드의 요청은 객체 단위가 아니라 노드 단위로 끝낸다. 송신 측은 그 키를 발급한 요청에 대한 거절일 때만 쓰지 않은 키를 회수한다.

## residual
- FND-903: 송신 측이 키를 발급한 뒤, 취소 거절을 받기 전에 재시작하면 쓰지 않은 키가 남는다(`unusedRequestKeys` 가 메모리에만 있음). 재현하지 않았다. 질문: 선언된 한계로 둘지, 연락처 파일에 함께 저장할지.

## 거절
- FND-904: 수락 중 카드를 지우면 거절이 두 번 간다. 두 번째는 `INVALID_REQUEST` 로 끝나고 상태에 영향이 없다.

## 클린 코드
- CC-901 (채택, 고치지 않음): 수락 시도를 취소하는 코드가 `removeContact` 835·852행과 `declineRequest` 1030-1031행에 중복된다.
- CC-902 (기각): CC-805 와 같은 원칙·위치(큰 클로저)이고 이 diff 이전부터 있었다.

## 회귀 (HEAD 99963543)
- 서버: 400 pass / 0 fail / 0 skip. 서버 tsc 는 오류가 없다.
- 프런트 단위 테스트: 133 pass / 0 fail / 1 skip(#275).
- 프런트 `tsc -b`: 이미 알려진 `MosaicContainer.tsx:961` 오류 하나뿐이다.
