---
run_id: 2026-11-28.buildergate.self-r3
mode: self
mode_flags: [--auto, --no-pipeline-emit, --req-filter FR-MSG-008, --base 555a892f, --head HEAD]
findings_total: 5
classified: { immediate_fix: 2, declared_limit: 0, discussion_needed: 3, rejected: 0 }
blocking_kept: 1
declared_limits: []
scope_widen_reasons: []
fix_iter: 1
recheck_iter: 1
regression_pass: true
test_sufficiency: not-run (stopped at NEEDS_USER before Phase 7.4)
closed_reqs_count: null
pr_responded: false
---
# 리뷰 결과: NEEDS_USER (fix-induced-defects-majority, residual 3건)

## 멈춘 이유
2회차의 `speckiwi review-round check` 판정은 `NEEDS_USER` 이고, 사유는 `earlier-fix-majority` 다. 2회차의 차단 finding 은 FND-311 하나뿐인데, 이 finding 은 1회차 수정(f7e1c248, 919e61df: FND-301 수정)이 만들었다. 그 밖에 사용자 결정을 기다리는 residual 이 3건(FND-302, 312, 313) 있다. 두 사유 모두 `--auto` 로 풀 수 없다.

## 범위
- 1회차: 전체 범위(555a892f..473d2661)를 봤다. 20개 파일, 서로 다른 hunk 내용 126개이고, 커버리지 대조를 통과했다. 시작 시점 스냅숏의 tree 는 609cf98a 다.
- 2회차: 회차 범위(609cf98a..acdbb2bc)를 봤다. 바뀐 파일 3개에 영향받는 파일 contacts.ts 를 더했다. 첫 제출에서는 앵커 3개가 부분 문자열이라 대조에 실패했다. 같은 회차 안에서 심볼 앵커로 다시 받아 대조를 통과했다.

## finding
- FND-301 (차단, 해소): `keys.ts` 의 `pairingFits` 가 대기 중인 제안 키도 이미 가진 키로 쳤다. 그래서 받는 쪽이 보낸 쪽의 일반 연결 코드를 붙여 넣으면 보낸 쪽이 그 링크를 거부했다. 테스트는 f7e1c248, 수정은 919e61df 다.
- FND-311 (차단, 미해결, introduced_by_round 1, 계열 pending-key-blocks-open-pairing): 연결 코드 붙여 넣기가 성공한 뒤에도 받는 쪽에 보낸 쪽의 제안 카드가 남는다. 그 카드를 수락하거나 방 참여자 목록에서 추가하면 `convertLink` 가 이미 무효가 된 제안 키로 링크를 덮어써서 연결이 끊긴다. 재현은 `r3b.test.mts` 의 S4 다. 분류기는 두 가지 수정을 제안했다. 하나는 `redeemContactCode` 에서 대기 중인 제안이 있으면 그 제안을 수락하는 것이다. 이 경우 `pairingFits` 는 원래대로 되돌리고, review H1 규칙은 그대로 유지된다. 다른 하나는 붙여 넣기에 성공했을 때 그 이름의 제안 카드를 지우는 것이다.
- FND-302 (residual): AC-10 의 MCP 원격 링크 안내와 버튼은 실제 흐름에서 실행될 수 없다. K2 결정에 따라 고정 키로 인증된 연결로는 제안을 보내지 않기 때문이다. SRS 를 고칠지 사용자 결정이 필요하다.
- FND-312 (residual): 1회차 수정 뒤로는 열린 연결 코드를 가진 사람이면 누구나, 대기 중인 제안 키를 가진 이름을 차지할 수 있다. review H1 규칙이 좁아진 것이다. 이 동작을 허용할지는 정책 결정이 필요하다. FND-311 을 받는 쪽에서 고치면 이 문제도 함께 사라진다.
- FND-313 (residual): `takeBackOffer` 가 이미 활성이 된 키까지 회수할 수 있다. 이 상태가 실제 흐름에서 생기는지는 증명되지 않았고, 같은 유형의 문제는 이 범위 전부터 있었다.

## 클린 코드
기능 루프가 멈춰서 클린 코드 라운드는 돌지 않았다. 채택한 지적(아직 반영하지 않음)은 CC-301~305 와 `keys.ts:18`, `keys.ts:156` 의 오래된 주석 2건이다.

## 회귀
- 서버: 380 pass / 0 fail / 0 skip. 이번 실행 전 기준선은 378/0/0 이었다.
- 서버 tsc: 오류 없음.
- 프런트 단위 테스트: 127 pass / 0 fail / 1 skip. skip 1건은 원래 있던 #275 다.
- 프런트 `tsc -b`: `MosaicContainer.tsx:961` 오류 하나뿐이다. 워크트리 환경 문제로 이미 알려진 오류다.
- 신규 실패는 0건이다.
