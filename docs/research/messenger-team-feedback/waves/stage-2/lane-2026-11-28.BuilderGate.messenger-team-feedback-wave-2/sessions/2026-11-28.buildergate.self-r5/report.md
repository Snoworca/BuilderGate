---
run_id: 2026-11-28.buildergate.self-r5
mode: self
mode_flags: [--auto, --no-pipeline-emit, --req-filter FR-MSG-008, --base 555a892f, --head HEAD]
findings_total: 7
classified: { immediate_fix: 2, declared_limit: 0, discussion_needed: 3, rejected: 2 }
blocking_kept: 1
declared_limits: [FND-313, FND-102, FND-404]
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
2회차의 `speckiwi review-round check` 판정은 `NEEDS_USER` 이고, 사유는 `earlier-fix-majority` 다. 2회차의 차단 finding 은 FND-511 하나뿐인데, 이 finding 은 1회차 수정(63084dff, fc46b35a: FND-501 수정)이 만들었다. residual 3건(FND-504, 512, 513)도 사용자 결정을 기다린다.

## 범위
- 1회차: 전체 범위(555a892f..18270d05)를 봤다. 20개 파일, 서로 다른 hunk 내용 131개이고, 커버리지 대조를 통과했다. 리뷰어는 `index.ts` 와 같은 방식으로 실제 키 저장소와 피어 링크 관리자를 이어 붙인 실제 스택 시험 장치를 썼다.
- 2회차: 회차 범위(ca3b1710..c84dd74f)에서 파일 3개를 봤고, 커버리지 대조를 통과했다.

## finding
- FND-501 (차단, 해소): 상대가 이미 동의한 경우, 받는 쪽은 피어 호출 안에서 링크를 전환한다. 이 전환이 응답이 지나갈 링크를 다시 시작해서, 추가한 쪽은 항상 `PEER_DISCONNECTED` 를 받았다. 테스트는 63084dff, 수정은 fc46b35a 이다. 이 결함은 이 레인의 28c8611b 부터 있었다.
- FND-511 (차단, 미해결, introduced_by_round 1, 계열 converted-answer-split-from-deferred-conversion-outcome)
  - 내용: 받는 쪽은 `converted` 로 먼저 응답한 뒤 다음 차례에 링크를 바꾼다. 이때 링크 저장이 실패하면 문제가 생긴다. 실패하는 경우는 두 가지다. 설정 검증이 거부하는 경우와, 운영 중 실제로 날 수 있는 디스크 쓰기 실패(ENOSPC, EACCES, Windows 의 EPERM)다.
  - 결과: 보낸 쪽은 이미 그 상대를 연결된 연락처로 표시하고, 키를 회수 대상에서 빼 버린다. 그래서 24시간 회수가 일어나지 않고, 받는 쪽이 나중에 거절해도 `INVALID_REQUEST` 로 거부된다. 디스크 쓰기 실패처럼 예외가 나는 경우에는 받는 쪽의 카드도 사라진다.
  - 재현: `r5b-deferred-fail.test.mts`. 18270d05 에서는 `LINK_SAVE_FAILED` 가 보낸 쪽에 전달되어 키를 회수했다.
  - 분류기 제안: 보낸 쪽은 `converted` 응답을 받아도 상대가 그 키로 실제 연결할 때까지 대기 기록을 남긴다. 받는 쪽은 지연 전환이 결과로 실패하든 예외로 실패하든 카드를 남긴다. 이 둘을 실제 스택 회귀 테스트로 고정한다.
- FND-504 (residual): AC-12 의 양보 규칙(`yieldsTo`)이 수락을 기다리는 키도 "키를 가진 상태"로 센다. 도달하는 경로는 찾지 못했다. 질문: AC-12 의 '연락처 키를 가진 경우'는 활성 키만 뜻하는가?
- FND-512 (residual): 받는 쪽이 `converted` 로 응답한 뒤 실제 전환이 일어나기 전, 한 틱 사이에 프로세스가 끝나면 제안이 영영 사라진다. 실행으로 증명하지는 못했다. 질문: 이 경우를 FND-511 수정에 포함할지, 그리고 응답하기 전에 제안을 먼저 저장해도 되는지.
- FND-513 (residual): 같은 상대가 예전에 보낸 제안 카드가 지연 전환 뒤에도 남을 수 있다. 실행하지 않았다. 질문: 상대 이름을 기준으로 함께 지울지, 이번 범위에서 고칠지.
- FND-502, FND-503 (거절): 결함 없이 끝난 탐색이다. AC-19 의 역순, 대기 카드 수락, 거절과 회수, AC-17 재연결을 확인했다.

## 클린 코드
- 1회차 지적: CC-501 은 기각했다. 대소문자를 그대로 비교하는 키는 보안상 의도한 것이다. CC-502 는 fc46b35a 에 `sentTo` 로 반영했다.
- 2회차 지적: CC-511(한 틱 시간 결합)과 CC-512(전환 사전 검사를 두 번 하는 것)를 채택했다. 둘 다 FND-511 수정 때 함께 다룬다.
- 클린 코드 라운드: 기능 루프가 멈춰서 돌지 않았다.

## 회귀 (HEAD fc46b35a)
- 서버: 398 pass / 0 fail / 0 skip. 서버 tsc 는 오류가 없다.
- 프런트 단위 테스트: 128 pass / 0 fail / 1 skip. skip 1건은 원래 있던 #275 다.
- 프런트 `tsc -b`: 이미 알려진 `MosaicContainer.tsx:961` 오류 하나뿐이다.
- 신규 실패는 0건이다.
