---
run_id: 2026-11-28.buildergate.self-w1r2
mode: self
mode_flags: [--auto, --no-pipeline-emit]
pr_url: null
findings_total: 12
classified: { immediate_fix: 3, declared_limit: 1, discussion_needed: 0, rejected: 8 }
blocking_kept: 0
declared_limits: [R3-004]
scope_widen_reasons: []
fix_iter: 2
recheck_iter: 2
regression_pass: true
test_sufficiency: pass
closed_reqs_count: null
pr_responded: false
verdict: PASS (check_review_round round 3)
---
# 셀프 리뷰 보고 — wave-1 lane 2차 (1c8aa0e2..HEAD)

## 1. 플래그 · 범위
`--base 1c8aa0e2 --head HEAD --req-filter FR-MCP-016,FR-MSG-004 --no-pipeline-emit --auto`. 1회차는 창 전체 14파일(리뷰어 2개로 분모를 나눔), 2·3회차는 직전 tree 이후 바뀐 파일(since-prev). 산문 · 거부 아티팩트 · 미분류 파일은 0건이다(항등식 14 = 14 + 0 + 0 + 0).

## 2. 회차
| 회차 | tree | 범위 | 차단 kept | 해소 | 커버리지 | check_review_round |
|---|---|---|---|---|---|---|
| 1 | ae8b936c | full 14파일 (hunk 84) | A-001, A-002 | — | 통과 | CONTINUE |
| 2 | c3c90396 | since-prev 2파일 (hunk 9) | R2-001 | A-001, A-002 | 통과 | CONTINUE |
| 3 | 3ed5f50a | since-prev 2파일 (hunk 6) | 0 (기록 R3-004) | R2-001 | 통과 | PASS |

## 3. 고친 차단 finding (계열 restart-replan-scope)
- A-001: 재시작한 뒤, 나중에 들어온 세션에 들어오기 전 글이 붙여넣어졌다. 커밋 c3b985f9(test) / 59f81d68(fix). 이 서버가 계획하지 않은 메시지는 settled 로 기록한다.
- A-002: settled 가 없는 예전 저장소로 처음 재시작할 때 NO_AGENT 로 건너뛴 글이 붙여넣어졌다. 같은 커밋에서 예전 저장소는 로그 전체를 settled 로 보도록 고쳤다.
- R2-001: continueRoom 으로 복사한 로그가 재시작 뒤 다시 붙여넣어졌다. c0e25d14(test) / 3842126d(fix). family_action single-rule 을 적용해, 방 기록을 만드는 네 경로가 모두 helper metaWithSettledLog 를 거친다.

## 4. 선언된 한계 (기록, 고치지 않음)
- R3-004: 호스트가 참여를 수락한 뒤 첫 이력 요청 전에 올라온 글은 참여자의 방 기록에는 들어가지만 b1·b2 에 붙여넣어지지 않는다. 재시작해도 0건이다. c0e25d14 · c3b985f9 에서도 같게 실패하는 기존 결함이고, 참여 경로(FR-MSG-010)는 이 lane 의 보장 범위 밖이다. 증거: evidence/R3-004.clsR3.test.ts. 차단으로 올릴지는 사용자가 정한다.

## 5. 거절 (사유)
- B-001: HTTP via 헤더로 LAN 태그를 위조할 수 없다(실행 PEER_AUTH_FAILED).
- B-002: 노드 이름은 대소문자를 구분하지 않는다.
- B-003: 실행 증거가 없고 AC-8 문구에 맞는다.
- R2-002: main 에는 재시작 뒤 재계획이 없으므로 업그레이드 뒤 첫 재시작의 동작은 업그레이드 전과 같다.
- R2-003: 실행 측정 결과 settled 가 2000건에서 멈추고 기능 실패가 없다(성능 주장).
- R3-001: 받아들인 한계(세션별 결과는 재시작 뒤 남지 않음)에 해당하고, 이번 변경 전후 동작이 같다.
- R3-002: 31분 뒤 정산에서 2000건으로 줄고 재붙여넣기는 0건이다.
- R3-003: peerAdopt 경로(hostTransfer)는 재시작 뒤 중복 · 오배달 0건이다.
- residual 은 0건이다.

## 6. 클린 코드 라운드 (3회)
- 고친 것: CC-A01/A02/A03(일부)/A04/A05, CC-B03/B04, CC-R2-01/R2-02, CC-R3-01/R3-04, CC2-01~05, CC3-01/03/04. 커밋 c3f8a0f5, ac7dfab7, c0c798d2, 71cc56e3, 997d2d88.
- 되돌린 것: CC-R2-03. acceptInvite 가 history 를 pasted 에 쓰지 않게 바꾸자 저장 meta 가 달라졌다(pasted 3→0). 71cc56e3 에서 되돌렸고 unresolved 로 둔다.
- unresolved: CC-R2-03(위), CC-B01(파일 이동 금지), CC-R3-03(PASTED_KEEP 상한 정책 통합은 동작을 바꿀 위험), CC2-06(make() 스텁은 범위가 달라 단언이 바뀜), CC3-02 일부(id 목록 이중 계산 — 중복 id 처리가 달라질 위험).
- dismissed: CC-B02(@req 관례), CC-R3-02(단일 진입점).
- acceptedThroughLanListener 의 반환 타입을 type predicate 로 바꿨다. 이 lane 이 새로 만든 함수라 기존 공개 계약이 아니며, 호출자는 그대로 컴파일된다.

## 7. 회귀
기준선 d0ff1e8e(server messenger/peer 257 pass / 0 fail) 대비 신규 실패 0건. server 299건 중 298 pass / 0 fail / 1 skip, server tsc 통과. frontend unit 118건 중 117 pass / 0 fail / 1 skip. frontend `tsc -b` 오류 1건(MosaicContainer.tsx:961 TS2769)은 lane 이 건드리지 않은 파일이다. 원인은 이 워크트리의 node_modules 에 react-mosaic-component 패치(tools/ensure-react-mosaic-patch.cjs, `reorderEnabled`)가 적용되지 않은 것이다. 본 체크아웃 node_modules 에는 패치가 있다. typescript 버전은 양쪽 모두 5.9.3 이다.

## 8. 테스트 충분성
`speckiwi coverage --tests --ids FR-MCP-016,FR-MSG-004` — gap 0, passed true.

## 9. 보장 범위
FR-MCP-016 AC-4/8/9, FR-MSG-004 AC-1/4/6-12. 호스트 결정 r2(메모리 재시도 큐, 세션별 결과 비영속)는 확정된 사항이다.
