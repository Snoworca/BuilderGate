---
run_id: 2026-11-28.buildergate.self-w3l1rfl
mode: self
mode_flags: [--auto, --no-pipeline-emit]
status: NEEDS_USER
reason: check_review_round round 4 verdict NEEDS_USER (earlier-fix-majority) — critical gate fix-induced-defects-majority
blocking_kept: 1   # FND-301
declared_limits: []
residual: [FND-302, FND-303]
regression_pass: true  # server 435/0, frontend 150/0/1 skip vs base 321+/100
test_sufficiency: no-run (stopped before Phase 7.4)
clean_code_rounds: 0 (not reached; functional loop stopped)
---
# 회차 요약
1회차(범위 b8a9c98f..aeaf0242, 23 파일): 차단 FND-001(고정 MCP 키 사칭 연락처가 공개 방 목록 범위에 들어감), FND-002(roomId 만으로 목록 항목을 합쳐 다른 연락처가 덮어씀), FND-003(재공지가 오면 참여 요청 pending 표시를 잃음). residual FND-004, FND-005. drop FND-006(매니페스트 검사는 base 에서도 실패).
수정 dac2f303/f039f695.
2회차: FND-001..003 해소. FND-004 실행으로 반증해 drop(실제 링크는 순서를 지킴, 500 프레임 역전 0). FND-005 실행으로 입증(요청자 시계 5분 빠르면 안 읽은 수 0, AC-8) → 차단. 수정 ec00de68/8c6ea5db.
3회차: FND-005 해소. residual FND-201(오프라인 재시도에서 readSeq·안내 띠 유실), FND-202(저장 PC 이전 중 승인 초대가 보통 초대로). 둘 다 실행으로 입증 후 수정 8ca5e077/aeffd8b7.
4회차: FND-201/202 해소. 새 차단 FND-301 — 3회차 수정이 autoJoin 의 sameNode(room.hostNode, from) 검사를 없애, 요청을 받은 저장 PC 가 다른 노드의 방으로 동의 없는 자동 참여를 유도할 수 있음(실행으로 재현). residual FND-302(스냅숏 순서 이동으로 지연·누락 가능), FND-303(이전 뒤 새 저장 PC 가 거절하면 초대가 조용히 남음).
check_review_round: NEEDS_USER, earlier-fix-majority(차단 1건 중 1건이 앞 회차 수정 유래).
# 클린 코드 지적(라운드 미진행, 기록만)
CC-001, CC-101(newPublicIds 가 roomId 기준), CC-102(hostNode 선택 매개변수), CC-103(directoryKey/publicRowKey 중복), CC-201, CC-202, CC-301, CC-302, CC-303.
