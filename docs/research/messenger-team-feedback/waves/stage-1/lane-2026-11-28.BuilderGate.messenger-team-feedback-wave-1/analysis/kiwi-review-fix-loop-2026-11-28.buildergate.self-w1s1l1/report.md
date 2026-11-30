---
run_id: 2026-11-28.buildergate.self-w1s1l1
mode: self
mode_flags: [--auto, --no-pipeline-emit]
findings_total: 18
blocking_kept: 1
declared_limits: []
scope_widen_reasons: []
fix_iter: 2
recheck_iter: 2
regression_pass: true
test_sufficiency: pass
closed_reqs_count: null
pr_responded: false
verdict: NEEDS_USER (check_review_round: earlier-fix-majority)
---
# 셀프 리뷰 보고 — wave-1 lane (1c8aa0e2..HEAD)

## 회차
| 회차 | 범위 | 차단 kept | 해소 | 커버리지 대조 |
|---|---|---|---|---|
| 1 | 전체 12 파일 | FND-001, 002, 003 | — | 통과 |
| 2 | since-prev 2 파일 | FND-101(001 계속: 재시작 뒤 재발), FND-102(첫 시도 검사 누락), FND-103(1회차 수정이 만든 입장 안내 유실) | 002, 003 | 통과 |
| 3 | since-prev 8 파일 | FND-201(2회차 수정이 만든 회귀: 입장 안내가 PASTE_FAILED 로 끝나면 배달마다 다시 씀) | 101, 102, 103, AC-8 잔여 | 통과 |

3회차 차단 1건이 모두 앞 회차 수정이 만든 것이라 `check_review_round` 가 NEEDS_USER(earlier-fix-majority)를 돌려줬다. --auto 로 풀 수 없는 멈춤이다.

## 남은 차단
- FND-201: server/src/services/messenger/roomService.ts 1605-1622 — greet() 콜백이 reason !== null 이면 사유와 상관없이 greeted 표식을 되돌린다. PASTE_FAILED(텍스트가 이미 써졌을 수 있음)에서도 표식이 풀려 이후 배달마다 안내를 다시 쓴다(실측 1→4회). 제안: NO_AGENT · NOT_IN_ROOM · 만료된 일시 거절에서만 표식을 되돌린다.

## residual (사용자 결정 필요)
- FND-004: 재시도 큐가 메모리에만 있어 재시작하면 대기 중 붙여넣기와 AC-8 최종 사유가 사라질 수 있음.
- FND-005: 5초마다 재시도할 때마다 messenger.paste.failed 로그(30분에 약 360줄), 백오프 없음.
- FND-006: 30분 한도를 큐에 넣은 시각부터 잼(planDelivery 는 message.at 기준).
- FND-202: 계획 단계 제외 집합이 settled 하나뿐이라, 실패 건이 많으면 오래된 성공 id 가 pasted 보다 먼저 빠짐.
- FND-203: MULTILINE_UNSUPPORTED 한 줄씩 경로에서 작업마다 endReason 을 다시 확인하지 않음.
- FND-204: 새 AC-1 테스트 2개가 실제 시간 대기(wait 20ms, pasteMs 100)에 의존(부하 6회 반복 통과).

## 거절
- FND-007: 정보성(결함 아님).

## 클린 코드
- 고침: CC-101, CC-102, CC-103(2회차 fixer).
- 시도하지 않음(실행이 NEEDS_USER 로 멈춰 클린 코드 라운드를 돌지 않음): CC-001(INPUT_REJECTED_REPLAY_PENDING 문자열 중복), CC-002(lan 판별이 두 모듈에 나뉨), CC-003(KeptReceipt 타입 중복), CC-004(report/reported 이름), CC-005 일부, CC-201(pasted·settled 이중 보관), CC-202(PASTED_KEEP 이름), CC-203(실시간 대기 헬퍼).

## 회귀
server 283 pass / 0 fail / 1 skip, tsc ok. frontend 117 / 0 / 1. frontend `tsc -b` 오류 1건(MosaicContainer.tsx reorderEnabled)은 lane 이 건드리지 않은 파일의 기존 오류.

## 테스트 충분성
`speckiwi coverage --tests --ids FR-MCP-016,FR-MSG-004` — gap 0, passed true.
