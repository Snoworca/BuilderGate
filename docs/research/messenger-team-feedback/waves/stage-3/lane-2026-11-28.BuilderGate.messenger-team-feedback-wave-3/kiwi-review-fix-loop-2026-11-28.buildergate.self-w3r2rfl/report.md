---
run_id: 2026-11-28.buildergate.self-w3r2rfl
mode: self
mode_flags: [--auto, --no-pipeline-emit]
status: PASS
blocking_kept: 0
residual: 0
regression_pass: true
test_sufficiency: gap (AC-25 only, release step)
clean_code_rounds: 3
---
범위 b8a9c98f..HEAD. 1회차(전체): 차단 FND-001(아직 참여하지 않은 사람을 내보내도 방 목록에서 안 빠짐) → 수정. FND-003·004 는 입증 후 수정, FND-002 는 측정 없는 성능 주장이라 drop.
2회차: FND-101(이미 참여한 사람의 재참여 세션 추가에 기록 줄 없음) 입증 후 수정.
3회차: 해소. FND-201(목록 참여 전 받은 초대가 남음)은 재현됐지만 AC 위반 없음 → drop, SRS 명확화 후보로 기록.
check_review_round: PASS.
클린 코드 3라운드: 고침 CC-A, D, E, F, G, K, 301, 302, 303, 401, 402, 403. 기각 CC-C, H, I, J, L. 미해결 CC-B(이 레인이 넣은 단언을 지워야 해서 적용 안 함).
