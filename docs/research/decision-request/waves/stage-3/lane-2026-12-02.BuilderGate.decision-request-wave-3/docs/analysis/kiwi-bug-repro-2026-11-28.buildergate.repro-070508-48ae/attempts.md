# 재현 시도 기록

| # | 단계 | 원인 후보 | 테스트 | 결과 |
|---|---|---|---|---|
| 1 | 1단계 | C1 | `server/src/services/messenger/roomServicePasteRefusal.test.ts` — `FR-MSG-004 AC-1, FR-MSG-016 AC-1: a message refused for a moment is still pasted once the session takes input again` | 재현(red). 의도한 단언에서 실패 |

## 시도 1 상세

- 실행: cwd=`server/`, `HOME`·`XDG_CONFIG_HOME` 를 새 임시 디렉토리로, 자격 증명 변수를 뺀 채 `npx tsx --test src/services/messenger/roomServicePasteRefusal.test.ts`. `npm_config_cache` 는 실제 캐시(`/home/beom/.npm`).
- 입력: 서버 하나(alice), 에이전트가 감지되고 bracketed paste 를 켠 세션 a1, 방 r. 첫 메시지를 보낼 때 paster 가 실제 paster 처럼 `false` 를 한 번 돌려주고(게이트웨이의 일시 거절), 두 번째 메시지 전에 거절이 풀린다.
- 관찰: 첫 메시지의 전달 결과는 `{"pasted":0,"waiting":0,"skipped":1,"skippedReasons":{"PASTE_FAILED":1}}`. a1 에 들어간 것은 입장 안내와 두 번째 메시지뿐이고, 첫 메시지는 거절이 풀린 뒤에도 끝내 붙여넣어지지 않았다.
- 판정: 실패는 준비 코드·import·타임아웃이 아니라 의도한 단언(`the first message never reached session a1`)에서 났다. 보고된 증상(받은 메시지 일부가 세션에 붙여넣어지지 않음, 다른 메시지는 붙여넣어짐)과 같다.
