---
run_id: 2026-11-28.buildergate.self-r2
mode: self
mode_flags: [--auto, --no-pipeline-emit, --req-filter FR-MSG-008, --base 555a892f, --head HEAD]
findings_total: 8
classified: { immediate_fix: 4, declared_limit: 0, discussion_needed: 0, rejected: 4 }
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
# 리뷰 결과 — NEEDS_USER (fix-induced-defects-majority)

## 멈춘 이유
2회차 `speckiwi review-round check` 판정이 `NEEDS_USER`, 사유는 `earlier-fix-majority` 다. 2회차의 차단 finding 은 FND-211 하나이고, 1회차 수정(dacf6906..b928078d, FND-202 수정)이 만든 것이다. 차단 1건 중 1건이 앞 회차 수정에서 나와 절반을 넘었다. 이 멈춤은 `--auto` 로 풀 수 없다.

## 회차
- 1회차(전체 범위 555a892f..HEAD, 19파일·113 hunk, 커버리지 통과): keep 3(FND-201, 202, 205 — 모두 차단), drop 2(FND-203 AC-12 동작, FND-204 FND-202와 같은 원인).
- 수정 1회(테스트 dacf6906, 구현 b928078d): FND-201 로컬 LAN_OFF 문구 · 연결 받기 꺼짐 시 새 연결 코드 복사 버튼 비활성, FND-202 제안 키를 대기 상태로 두어 수락 전 연락처 권한 없음, FND-205 거절 응답을 기다리지 않음. 이 레인에서 추가한 단언 `connectFailureKey('LAN_OFF') === receivingOff` 를 null 로 바꿈(기준선 555a892f 에는 없던 단언이며 리뷰어가 정당한 교정으로 판정).
- 2회차(회차 범위 7파일, 커버리지 통과 — 첫 제출은 부분 문자열 앵커 2개로 대조 실패, 같은 회차에서 앵커를 고쳐 다시 대조): FND-201·202·205 해소. 새 차단 FND-211, drop FND-212·213(실행으로 반증).

## 남은 차단
- FND-211 (contacts.ts 931-939 부근, 계열 pending-offer-contact-scope, introduced_by_round 1): 대기 중인 키는 isContact 가 false 라서 같은 노드에 addParticipantContact 를 다시 부르면 키를 새로 발급해 받는 쪽이 저장한 K1 을 무효로 만든다. 다시 보낸 호출이 실패하면 revokeContact 가 키를 모두 지운다. 실제 경로: MembersPanel.tsx:144 연락처 추가 버튼은 요청 중에도 막히지 않는다. 재현: scratchpad/r2/reoffer.test.mts, reoffer-fail.test.mts (HEAD red, 5d7c8e83 green). 분류기 제안: 대기 중이거나 활성인 연락처 키가 이미 있으면 addParticipantContact 가 바로 반환. contacts.ts:722, 1009 의 다른 isContact 호출도 같은 공백이 있는지 확인.

## 클린 코드
기능 루프가 멈춰 클린 코드 라운드는 돌지 않았다. 1회차 수용: CC-202, 203, 204, 004, 005, 103. 기각: CC-201, 001, 002, 003, 006, 102. 2회차 수용: CC-211(쓰이지 않는 receivingOff 키), 212, 214. 기각: CC-213.

## 회귀
서버 374/0/0 (기준선 321/0/1), 프런트 126/0/1 (기존 #275 skip). 신규 실패 0.
