---
run_id: 2026-11-28.buildergate.self-r4
mode: self
mode_flags: [--auto, --no-pipeline-emit, --req-filter FR-MSG-008, --base 555a892f, --head HEAD]
findings_total: 5
classified: { immediate_fix: 3, declared_limit: 0, discussion_needed: 2, rejected: 0 }
blocking_kept: 1
declared_limits: [FND-313 (host decision), FND-102 (earlier)]
scope_widen_reasons: []
fix_iter: 1
recheck_iter: 1
regression_pass: true
test_sufficiency: not-run (stopped at NEEDS_USER before Phase 7.4)
closed_reqs_count: null
pr_responded: false
---
# 리뷰 결과: NEEDS_USER (fix-induced-defects-majority, residual 2건)

## 멈춘 이유
2회차의 `speckiwi review-round check` 판정은 `NEEDS_USER` 이고, 사유는 `earlier-fix-majority` 다. 2회차의 차단 finding 은 FND-410 하나뿐인데, 이 finding 은 1회차 수정(5bcbd6bd, 5a4fb751: FND-401·403 수정)이 만들었다. 그 밖에 residual 2건(FND-402, 404)이 남아 있다.

## 범위
- 1회차: 전체 범위(555a892f..7ec261ee)를 봤다. 20개 파일, 서로 다른 hunk 내용 127개이고, 커버리지 대조를 통과했다.
- 2회차: 회차 범위(6bdd0f3f..51389583)에서 파일 4개를 봤고, 커버리지 대조를 통과했다.

## finding
- FND-401 (차단, 해소): 연락처를 지워도 그 노드에 묶인 재연결 코드가 유효해서, 지운 상대가 연락처 권한을 되찾을 수 있었다. 테스트는 5bcbd6bd, 수정은 5a4fb751 이다.
- FND-403 (차단, 해소): 피어 호출이 시간 초과나 연결 끊김으로 끝나면 제안 키를 회수했다. 그 뒤 받는 쪽이 이미 받아 둔 카드를 수락하면 죽은 키로 링크가 바뀌었다. 테스트와 수정은 FND-401 과 같은 커밋이다.
- FND-410 (차단, 미해결, introduced_by_round 1, 계열 offer-kept-after-undelivered-call): FND-403 수정이 시간 초과와 연결 끊김을 모두 "전달됐을 수 있음"으로 본다. 그런데 `peerLinkManager.call` 은 프레임을 보내지 못했을 때도 `PEER_DISCONNECTED` 를 돌려준다(`peerLinkManager.ts:779`). 그래서 제안이 실제로 닿지 않았어도 다음 세 가지가 48시간 동안 계속된다.
  - 다시 추가해도 아무것도 보내지 않고 성공이라고 답한다.
  - 받는 쪽의 주소 요청은 409 `REQUEST_PENDING` 으로 거부된다.
  - 받는 쪽이 코드를 붙여 넣으면 보낸 쪽이 그 링크를 거부한다.

  재현 테스트는 `n1.test.ts` 이며, 7ec261ee 에서는 통과한다. 분류기는 두 가지를 제안했다. 첫째, `peerLinkManager` 가 "보내지 못함"과 "보냈으나 응답 없음"을 구분해 알린다. 둘째, 결과를 알 수 없는 제안은 같은 키로 다시 보낼 수 있게 하고, FND-211 의 조기 반환과 `REQUEST_PENDING` 은 상대가 확인한 제안에만 적용한다.
- FND-402 (residual, 사용자 결정 필요): 받는 쪽의 카드가 24시간 뒤 만료되면, 보낸 쪽이 48시간 동안 대기 키를 들고 있는 사이에 연결 코드도 주소 요청도 실패한다. 받는 쪽의 거절 응답이 유실된 경우도 같다. 이 문제는 호스트 결정 H1 에서 나온 것이다. 선택지는 셋이다. (A) 대기 키만 가진 노드에는 열린 토큰을 허용해 H1 을 완화한다. (B) 받는 쪽 TTL 인 24시간에 회수한다. (C) `ok:true` 대신 실패를 알린다.
- FND-404 (residual): 이름으로 넘기는 hello 정보가 동시에 들어오는 hello 와 섞일 수 있다는 지적이다. 재현되지 않았고, 이미 선언된 한계 FND-102 와 같은 종류다. 분류기는 거절을 제안했지만, residual 은 고정 규칙에 따라 논의 필요로 둔다.

## 클린 코드
기능 루프가 멈춰서 클린 코드 라운드는 돌지 않았다.
- 채택(아직 반영하지 않음): CC-401(주석 위치), CC-402(쓰이지 않는 `receivingOff` 키), CC-403(`removeContact` 의 `keyHolder` 에 `contactKeyHolder` 쓰기), CC-404(라우트의 중복 삼항). 2회차의 문자열 결합 지적은 FND-410 수정에 포함한다.
- 기각: 2회차의 "토큰 무효화를 두 곳에서 강제한다"는 지적. 디스크에 남은 예전 토큰을 막으려면 두 곳 모두 필요하다.

## 회귀 (HEAD 5a4fb751)
- 서버: 389 pass / 0 fail / 0 skip.
- 서버 tsc: 오류 없음.
- 프런트 단위 테스트: 128 pass / 0 fail / 1 skip. skip 1건은 원래 있던 #275 다.
- 프런트 `tsc -b`: `MosaicContainer.tsx:961` 오류 하나뿐이다. 워크트리 환경 문제로 이미 알려진 오류다.
- 신규 실패는 0건이다.
