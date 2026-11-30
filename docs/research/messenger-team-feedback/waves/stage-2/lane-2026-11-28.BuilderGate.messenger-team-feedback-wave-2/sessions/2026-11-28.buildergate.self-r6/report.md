---
run_id: 2026-11-28.buildergate.self-r6
mode: self
mode_flags: [--auto, --no-pipeline-emit, --req-filter FR-MSG-008, --base 555a892f, --head HEAD]
findings_total: 7
classified: { immediate_fix: 4, declared_limit: 0, discussion_needed: 2, rejected: 1 }
blocking_kept: 2
declared_limits: [FND-102, FND-404]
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
2회차의 `speckiwi review-round check` 판정은 `NEEDS_USER` 이고, 사유는 `earlier-fix-majority` 다. 2회차의 차단 finding 2건(FND-611, 612)은 모두 1회차 수정(8fe710db, d0b75567: FND-601·602 수정)이 만들었다. residual 2건(FND-603, 613)도 사용자 결정을 기다린다.

## 범위
- 1회차: 전체 범위(555a892f..96e48835)를 봤다. 20개 파일, 서로 다른 hunk 내용 120개이고, 커버리지 대조를 통과했다. AC-10 은 호스트가 바꾼 기준(996a619b, 1b9ec07e)으로 봤다.
- 2회차: 회차 범위(6f9e48cd..4f9485ca)에서 파일 4개를 봤고, 커버리지 대조를 통과했다.

## finding
- FND-601 (차단, 해소): 키를 발급하자마자 보낸 쪽이 대기를 끝냈다. 그래서 키 응답이 유실되거나 링크 전환이 실패한 뒤 거절이나 만료가 오면, 쓰지 않은 키가 보낸 쪽에 남았다.
- FND-602 (차단, 해소): 열린 요청이 없어도, 사용자가 한 번 동의한 상대이기만 하면 키를 발급했다. 거절된 뒤에도 마찬가지였다. 그래서 방 키만 가진 상대가 연락처 권한을 얻을 수 있었다.
- FND-611 (차단, 미해결, introduced_by_round 1)
  - 내용: 만료 시간은 요청을 보낸 시각부터 잰다. 그래서 받는 쪽이 24시간 창의 끝 무렵에 수락하고, 다시 연결하기 전에 PC 가 잠들면, 이미 전환된 링크에 저장된 키를 보낸 쪽이 만료로 회수한다.
  - 결과: 받는 쪽 링크는 `PEER_AUTH_FAILED` 로 계속 실패하고, 보낸 쪽 목록에서는 사라진다.
  - 재현: `expiry-in-use-key.test.ts`. 96e48835 에서는 통과한다.
  - 분류기 제안: 키를 발급하는 시점에 요청의 창을 새로 시작한다. 요청을 끝내는 처리는 `endSentRequest(node, reason)` 하나로 합친다.
- FND-612 (차단, 미해결, introduced_by_round 1)
  - 내용: 요청이 열려 있는 동안 받는 쪽이 보낸 쪽의 연결 코드로 짝을 맺으면, 실제로는 연결된 연락처인데도 최대 24시간 동안 '요청 대기'로 보인다. `notePeerHello` 가 키를 발급한 요청만 끝내기 때문이다.
  - 재현: `paired-shown-requested.test.ts`.
  - 분류기 제안: 그 상대가 어떤 연락처 키로 접속하든 열린 요청을 끝낸다. 대기 행 대신 연락처 행을 숨기는 조건은 키를 발급한 요청으로 좁힌다.
- FND-603 (residual): 키를 다시 요청하면 같은 키를 돌려주는데, 이 키를 메모리에만 둔다. 보낸 쪽이 재시작하면 쓰지 않은 키가 새 키로 바뀐다. 질문: 재시작 뒤에도 같은 키를 돌려줘야 하는가?
- FND-613 (residual): 발급했지만 아직 쓰이지 않은 키가 있는 동안, 보낸 쪽은 그 상대를 이미 연락처로 친다. 그래서 코드 짝맺기는 H1 규칙으로 거부되고, 주소 요청은 `NAME_TAKEN` 으로, 방 링크 만들기는 건너뛰어진다. 질문: 그 키로 처음 접속하기 전에도 연락처로 쳐야 하는가?
- FND-604 (거절): 보낸 쪽이 요청을 철회해도 받는 쪽에 카드가 남는다. 키는 남지 않으므로 AC 밖의 UX 문제다.

## 클린 코드
기능 루프가 멈춰서 클린 코드 라운드는 돌지 않았다.
- 2회차에 반영: CC-603(`issued!` non-null 단언 제거).
- 채택했지만 아직 반영하지 않음: CC-601(실제 스택 시험 장치와 `index.ts` 에 같은 연결 코드가 따로 있음), CC-602(accept 라우트의 분기), CC-611(요청을 끝내는 처리를 하나로 합치기).

## 회귀 (HEAD d0b75567)
- 서버: 381 pass / 0 fail / 0 skip. 서버 tsc 는 오류가 없다.
- 프런트 단위 테스트: 128 pass / 0 fail / 1 skip. skip 1건은 원래 있던 #275 다.
- 프런트 `tsc -b`: 이미 알려진 `MosaicContainer.tsx:961` 오류 하나뿐이다.
- 신규 실패는 0건이다.
