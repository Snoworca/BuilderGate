# 입력 기록 — GitHub 이슈 #358

출처: GitHub 이슈 #358 본문(docs/research/decision-followup/investigation/issues.md 에 옮겨 둔 글), 호출자 지시.

## 358-1 lightThemeTokens 색 가드 실패

- 증상: `frontend/tests/unit/lightThemeTokens.test.ts` 의 `FR-UIDS-018 AC-4: live stylesheets draw no colour of their own, outside a short list with reasons` 가 실패한다.
- 기대 동작: 실사용 스타일시트에 색 리터럴이 없다(토큰을 거치거나 사유 있는 예외 목록에 있다). 테스트가 통과한다.
- 실제 동작: `components/UsageLimits/UsageLimits.css` 의 `.usage-mark-claude { color: #d97757 }` 때문에 실패한다.
- 재현 절차: 위 테스트 파일을 돌린다.
- 환경과 버전: 커밋 `4d04138b`(2026-12-02) 측정, `main` 의 `f16a2c05` 도 같은 파일 내용.

## 358-2 WsRouter 입력 보존 테스트의 간헐 실패

- 증상: 서버 모놀리식 러너의 `WsRouter preserves queued input across replay refresh` 가 간헐적으로 실패한다.
- 기대 동작: 이 테스트가 매번 통과한다.
- 실제 동작: 2026-12-04, 커밋 `a1b052df` 워크트리에서 1회 실패, 같은 커밋에서 5회 연속 통과. 실패 출력은 기록되지 않았다(docs/research/decision-request/waves/stage-X/wave-7.show.json 의 메모뿐).
- 재현 절차: 보고되지 않음(전체 러너를 돌렸을 때 1회).
- 환경: 보고되지 않음(호스트 verify.sh, WSL 로 추정되나 기록 없음).
