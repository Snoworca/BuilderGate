# 원인 후보 (정적 분석, 실행 전)

호출 경로: 보관 PC `hostAppend` / 참여 PC `applyFromHost` / 보관 PC 부재 시 `send` → `RoomService.deliverLocally`(roomService.ts:1540) → `planDelivery`(delivery.ts:79) → `enqueuePaste` → `drainPastes` → `pasteBatch` → `pasteOnce`(roomService.ts:1587-1632) → `deps.paster.paste` = `createMessengerPaster`(index.ts:653-682) → `buildRoomPaste`(pasteFrame.ts:21) → `SessionInputGateway.submitInput`(SessionInputGateway.ts:126-) → `sessionManager.writeInput`.

## C1 (high) 붙여넣기는 한 번만 시도한다. 일시적인 거절도 영구 누락이 된다

- 무엇: 메시지를 계획에 넣는 순간 `record.meta.pasted` 에 "붙여넣음" 으로 적고(roomService.ts:1549-1550), 실제 붙여넣기 결과가 거절이어도 다시 시도하지 않는다(roomService.ts:1609-1631, 실패는 로그와 수신 확인의 skipped 로만 남는다). 다음 전달에서도 `alreadyPasted` 로 걸러진다(roomService.ts:1547-1548, delivery.ts:94).
- 거절이 일시적으로 생기는 경로:
  - 그 세션을 보고 있는 브라우저 클라이언트 하나라도 replay 또는 screen repair 대기 중이면 게이트웨이가 거절한다: 메신저 paster 가 `replayPolicy: 'reject'` 로 보낸다(index.ts:672), 게이트웨이가 `replayPending || screenRepairPending` 이면 `INPUT_REJECTED_REPLAY_PENDING`(SessionInputGateway.ts:131-134), 대기 상태는 모든 WS 클라이언트를 OR 한다(WsRouter.ts:6633-6644). 구독·재연결·화면 복구 요청 때 잠깐 켜진다(WsRouter.ts:3969-3974, 4269).
  - paster 는 그 거절을 bare `false` 로 돌려주므로(index.ts:681 `return isAccepted(result)`) 이유가 `PASTE_FAILED` 로 뭉개진다(roomService.ts:2102-2107).
  - 에이전트 TUI 가 그 순간 DECSET 2004 를 켜지 않은 상태(기동 직후 등)면 `AGENT_NOT_READY`(index.ts:659, pasteFrame.ts:21-28). 이 거절 자체는 FR-MSG-004 AC-2 가 정했지만, 다시 시도하지 않는 것은 어디에도 정하지 않았다.
- 간헐성과 맞는 이유: 거절 조건이 브라우저의 일시 상태와 화면 상태에 달려 있어 같은 조작에서도 될 때와 안 될 때가 있다.
- 실패해야 할 가장 작은 단위: `RoomService` 의 로컬 전달(deliverLocally → pasteBatch). FakeNetwork 하네스의 paster 가 실제 paster 처럼 `false` 를 한 번 돌려주면 된다.

## C2 (medium) 에이전트 감지가 전달하는 순간 한 번만 판정되고, 놓친 메시지는 다시 붙여넣지 않는다

- 무엇: `canPaste` 는 전달하는 순간의 `sessions.list()` 의 `agent !== null` 이다(roomService.ts:1543-1544). 그때 감지가 null 이면 NO_AGENT 로 세고 끝난다(roomService.ts:1559-1563). 감지는 포그라운드 앱이 `ownership === 'foreground_app'` 일 때만 잡히고(SessionManager.ts:4269-4271), 그렇지 않으면 MCP 레지스트리 상태에 기대는데 `completed`/`failed` 면 null 이다(agentDetection.ts:10, 23-25).
- "전달하는 순간 감지된 세션에만" 은 FR-MSG-004 AC-1 이 정한 동작이므로, 다시 시도하지 않는 것은 명세대로일 수 있다. 감지가 실제 에이전트를 놓치는 것은 버그일 수 있다.
- 가장 작은 단위: `detectSessionAgent`(agentDetection.ts:12), `deliverLocally`.

## C3 (medium) 밀린 메시지 요약이 개별 메시지를 대신한다. 나이 판정이 보낸 PC 의 시계를 쓴다

- 무엇: 한 세션 앞으로 5개 넘게 오거나 가장 오래된 메시지가 30분을 넘으면 요약 한 줄만 붙여넣는다(delivery.ts:95-107). 나이는 보낸 서버가 찍은 `message.at`(roomService.ts:953) 과 받는 서버의 `now` 를 비교한다(delivery.ts:96-97). 두 PC 시계가 30분 넘게 어긋나면 메시지 하나도 요약 줄로 바뀐다.
- 5개 초과 요약은 FR-MSG-006 이 정한 동작이다. 시계 차이로 인한 요약은 FR-MSG-006 의 "older than 30 minutes" 에 맞지 않는다.
- 가장 작은 단위: `planDelivery`.

## C4 (low) @사람 만 지정하면 어느 세션에도 붙여넣지 않고, 방 화면에 아무 상태도 보이지 않는다

- 무엇: `isForSession` 은 `to` 에 세션 ID 가 없으면 false(delivery.ts:66-71). `@bob` 이 bob 의 세션 이름이 아니라 사람 bob 으로 풀리면(mentions.ts:121-124) 대상 세션이 0 이고, 화면은 targets 0 이면 상태를 보이지 않는다(messengerModel.ts:72).
- FR-MSG-003 AC-4 가 정한 동작이다(버그가 아닐 가능성이 높다). 사용자 기대와 다를 수 있다.

## C5 (low) 보관 PC 의 push 실패를 무시한다

- 무엇: `pushDeliver` 가 `deliver` 호출 결과를 보지 않는다(roomService.ts:1064-1068). 연결된 채로 호출이 실패하면 그 참여 PC 는 다음 메시지(순번 틈 → sync, roomService.ts:808) 나 재연결(roomService.ts:229) 때까지 그 메시지를 받지 못한다. 누락이 아니라 지연이다.

## 관련 요구

FR-MSG-004(AC-1, AC-2, 요구 문장 "shall paste it into each receiving local session"), FR-MSG-016 AC-1("모두 붙여넣는다"), FR-MSG-006, FR-MSG-003 AC-4, FR-MSG-002 AC-4. 재시도나 일시 거절을 정한 요구는 없다(search_requirements "붙여넣기 실패 재시도 보류 paste retry refused" 결과 0건).
