---
run_id: 2026-11-28.buildergate.self-r7
mode: self
mode_flags: [--auto, --no-pipeline-emit, --req-filter FR-MSG-008, --base 555a892f, --head HEAD]
findings_total: 3
classified: { immediate_fix: 2, declared_limit: 0, discussion_needed: 1, rejected: 0 }
blocking_kept: 2
declared_limits: [FND-102, FND-404]
scope_widen_reasons: []
fix_iter: 0
recheck_iter: 0
regression_pass: true
test_sufficiency: not-run (stopped after round 1)
closed_reqs_count: null
pr_responded: false
---
# 리뷰 결과: 1회차 뒤 멈춤 (호스트 지시). 차단 2건, residual 1건 열림

## 멈춘 이유
호스트 지시에 따라 윈도 리뷰를 한 번 돌리고, 결과와 관계없이 멈췄다. 1회차의 `check_review_round` 판정은 `CONTINUE` 다(차단 2, residual 1, 앞 회차 수정이 만든 차단 0). 수정 회차는 돌리지 않았다. 차단과 residual 이 남아 있으므로 TASK_DONE 이 아니다.

## 범위
1회차는 전체 범위(555a892f..763decab)를 봤다. 20개 파일, 서로 다른 hunk 내용 120개이고, 커버리지 대조를 통과했다.

## finding
- FND-701 (차단, 미해결, 계열 retired-mcp-card-button)
  - 내용: 연락처 요청 카드의 'MCP 링크 지우고 연결' 버튼은 실제 흐름에서 항상 `INVALID_REQUEST` 로 실패한다. 받는 쪽이 키를 요청하는 연결이 고정 키로 인증된 MCP 링크인데, 보낸 쪽은 그 연결에서 온 키 요청을 거부한다.
  - 판단: 바뀐 AC-10 과 D-008 은 이 버튼을 더 요구하지 않는다. 키를 먼저 보내던 예전 설계가 남긴 기능이다.
  - 재현: `mcpAccept.test.ts`.
  - 분류기 제안: 버튼과 `removeMcpLink` 경로를 지우고, 카드에는 MCP 링크를 먼저 지워야 한다는 안내만 남긴다.
- FND-702 (차단, 미해결, 계열 contact-request-ordering-race)
  - 내용: 이미 동의한 받는 쪽이 보낸 'accepted' 응답과 키 요청이 한 번에 읽히면, 보낸 쪽이 아직 요청을 열린 것으로 기록하기 전이라 키 요청을 거부한다.
  - 재현: `race.test.ts`.
  - 분류기 제안: 요청을 보내기 전에 열린 요청으로 기록하고, 호출이 실패하면 그 기록을 끝낸다.
- FND-703 (residual)
  - 내용: 받는 쪽 카드는 카드를 받은 시각부터 만료를 잰다. 그래서 만료 직전에 수락하면 이미 만료된 보낸 쪽 요청에 막힐 수 있다. 재현하지는 못했다.
  - 질문: 연락처 요청 인자에 보낸 쪽의 요청 시각을 실어 카드 만료를 맞출지, 아니면 만료 직전 수락 실패를 선언된 한계로 둘지.

## 클린 코드
클린 코드 라운드는 돌지 않았다. CC-701 과 CC-702 는 각각 FND-701, FND-702 수정에 포함한다.

## 회귀 (HEAD 763decab)
- 서버: 382 pass / 0 fail / 0 skip. 서버 tsc 는 오류가 없다.
- 프런트 단위 테스트: 129 pass / 0 fail / 1 skip. skip 1건은 원래 있던 #275 다.
- 프런트 `tsc -b`: 이미 알려진 `MosaicContainer.tsx:961` 오류 하나뿐이다.
