# 원인 후보

## 358-1

| ID | 무엇이 잘못됐나 | 근거 | 확신도 | 가장 작은 단위 |
|---|---|---|---|---|
| C1 | `.usage-mark-claude` 가 색 리터럴 `#d97757` 을 직접 쓴다. 같은 값의 토큰 `--agent-claude` 가 이미 있고(다크 #d97757, 라이트 #c15f3c) 이 규칙만 토큰을 거치지 않는다. 그래서 라이트 테마에서도 다크 값이 남는다 | frontend/src/components/UsageLimits/UsageLimits.css:114, frontend/src/styles/tokens.css:177, frontend/src/styles/tokens.css:476, 가드 frontend/tests/unit/lightThemeTokens.test.ts:429-449 | high (가드가 이 줄을 이름으로 보고한다고 이슈가 적음, 정적으로도 COLOUR_LITERAL 정규식에 맞음) | lightThemeTokens.test.ts 의 AC-4 스타일시트 가드 |

## 358-2

테스트 본문(server/src/test-runner.ts 의 `testWsRouterPreservesInputQueueAcrossReplayRefresh`)은 전부 동기 호출이다(handleSubscribe → handleInput → refreshReplaySnapshots → handleScreenSnapshotReady). 동기 테스트 안에서는 타이머가 끼어들 수 없으므로, 결과를 바꿀 수 있는 것은 실제 시계를 읽는 분기뿐이다. 그 경로에서 시계를 읽는 곳을 전수했다.

| ID | 무엇이 잘못됐나 | 근거 | 확신도 | 가장 작은 단위 |
|---|---|---|---|---|
| C1 | 대기열에 넣은 입력은 `queuedAt: Date.now()` 를 받고, ACK 때 `Date.now() - queuedAt > 3000` 이면 PTY 에 쓰지 않고 `timeout` 으로 거절한다. 테스트는 실제 시계를 고정하지 않으므로 handleInput 과 handleScreenSnapshotReady 사이에 3초가 넘게 흐르면(GC·스왑으로 프로세스가 멈춤, WSL 시계 보정으로 시계가 뜀) `calls.writeInput` 이 `[]` 이 되어 마지막 deepEqual 이 실패한다 | server/src/ws/WsRouter.ts:180 (MAX_REPLAY_QUEUED_INPUT_AGE_MS = 3_000), WsRouter.ts:3614 (queuedAt), WsRouter.ts:5259-5272 (만료 거절), server/src/test-runner.ts:479 (등록), 같은 파일의 `testWsRouterPreservesInputQueueAcrossReplayRefresh` | medium (경로에서 시계를 읽는 유일한 분기이나, 동기 테스트 하나가 3초를 넘기려면 큰 정지나 시계 점프가 필요하고 실패 출력이 남아 있지 않다) | 이 테스트 하나 |
| C2 | 앞선 테스트가 남긴 unref 타이머(REPLAY_ACK_TIMEOUT_MS 5s 등)가 모듈 수준 상태를 바꿔 순서·시간에 따라 결과가 달라진다 | WsRouter.ts:123 | low (WsRouter.ts 에 모듈 수준 가변 상태가 없다: `^let/var`, 모듈 수준 `new Map` 0건. 라우터는 테스트마다 새로 만든다) | 반증용 |

Ruled out: replayToken 은 uuidv4(WsRouter.ts:6298)라 같은 밀리초에도 겹치지 않는다. SessionInputGateway 의 Date.now 는 감사 ID 생성(SessionInputGateway.ts:395)뿐이다. 연속성 만료(WsRouter.ts:3123, 6102)는 이 테스트의 클라이언트에 연속성 기록이 없어 닿지 않는다.

## 관련 요구

- FR-UIDS-018 AC-4 (358-1)
- FR-BGSTAB-015 AC-6 (재생 입력 TTL 설정 계약, 358-2 관련 — 3초 상수 자체를 정한 요구 문장은 찾지 못했다)
