# main 변경 분석 — messenger-team-feedback 병합 전

- 작성일: 2026-11-30
- 범위: run 기준점 `d0ff1e8e` 부터 `origin/main` `6506db06` 까지 33개 커밋
- 목적: 충돌을 풀기 전에 main 이 무엇을 고쳤는지 정리하고, 같은 함수에서 run 의 변경과 어떻게 맞물리는지 확인한다.
- 비교 대상: run 브랜치 `kiwi/orch/2026-11-28.BuilderGate.messenger-team-feedback/integration` (`a1de680e`)

## 1. main 변경 목록

| 묶음 | 커밋 · PR | 고친 문제 | 주요 파일 · 함수 | 지키는 테스트 |
|---|---|---|---|---|
| A. 정전 뒤 방 복구 | `81352e73`, `8c8a53e4`, PR #286 (이슈 #285) | 저장 중 정전으로 `rooms.json` · `invites.json` · 수신 기록 파일이 NUL 로 채워져 방이 모두 사라졌다. 임시 파일을 fsync 없이 rename 한 것이 원인이다. | `atomicStoreWrite.ts` `writeDurably` (AC-1), `roomStore.ts` `readState` · `publishState` · `listLogRooms` · `readLines` 의 NUL 제거 (AC-2, AC-3, AC-5), `roomRebuild.ts` `rebuildRoomFromLog` (AC-4), `roomService.ts` `rebuildUnlistedRooms` · `adoptAfterRebuild` · `roomCopy` · `applyFromHost` 의 `rebuiltFrom` 처리 | `atomicStoreWrite.test.ts` FR-MSG-017 AC-1, `roomStore.test.ts` FR-MSG-017 AC-2 · AC-3 · AC-4 · AC-5, `roomService.test.ts` FR-MSG-017 AC-4 7건 |
| B. 세션 빠짐 · 감지 해제 로그 | `b12713f7`, `afa6f59a`, PR #282 | 다른 서버 세션이 방에서 빠지거나 「에이전트 없음」이 되어도 원인을 로그로 가릴 수 없었다. | `roomService.ts` `reconcileSessions` 의 `messenger.session.removed` 로그와 `removalFailLogged`, `SessionManager.ts` 의 `[AgentDetect]` 줄, `testHarness.ts` 의 `logs` | `roomService.test.ts` FR-MSG-001 AC-7 2건, `SessionManagerAgentDetectLog.test.ts` |
| C. 한글 조합 뒤 Space 중복 | `770d4bd2`, `1a449870`, `c04356dd`, PR #284 (이슈 #283) | 한글 조합 중 Space 가 두 번 전송되고, 늦게 온 키가 사라졌다. | `frontend/patches/xterm-composition.mjs` revision 9 | `xtermCompositionRace.test.ts` |
| D. 라이트 테마 | `136aa083` ~ `15732379`, PR #280 | 라이트 테마가 없었다. 화면 색을 토큰으로 옮기고 라이트 값을 붙였다. | `styles/tokens.css`, `theme/appTheme.ts`, `Messenger.css` · `ContextMenu.css` 등 CSS 의 원색을 `var(--…)` 로 교체, 설정의 테마 선택 | `lightThemeTokens.test.ts`(원색이 CSS 에 남으면 실패), `appTheme.test.ts`, `terminalLightTheme.test.ts`, `themeSetting*.test.ts` |
| E. 터미널 성능 · 권한 | `2362bf4c`, `32b35eb3`, `e91a5be6` | 키 입력과 에코가 한 프레임 늦었고, 스크롤백이 길수록 서버 비용이 늘었으며, 다시 만든 런타임이 드라이버 lease 를 잃었다. | `headlessTerminal.ts`, `SessionManager.ts`, `terminalRenderThrottle.ts` 등 | `headlessRetainedMetrics.test.ts`, `terminalInputLeadingEdge.test.ts`, `terminalRenderImmediate.test.ts` 등 |
| F. 그리드 세로 쌓기 | `4a2b1323`, PR #278 | 그리드 타일을 위아래로 쌓는 버튼이 없었다. | `utils/mosaic.ts`, 로케일 `grid.toolbar.horizontal` | `gridStackRows.test.ts` |
| G. 릴리즈 | `8092c9fb` (0.11.14), `6506db06` (0.11.15) | 위 변경의 릴리즈 노트와 버전 | `docs/release-note/*`, `package.json` | - |

C, E, F 는 run 이 건드리지 않은 파일만 바꿨다. 충돌도 상호작용도 없다.

## 2. run 변경과 맞물리는 지점

### 2.1 `roomStore.ts` — 정전 내구성(A) 과 run 의 새 저장 필드

- run 은 `RoomMeta` 에 `settled`(FR-MSG-004 AC-6, AC-10), `announced` · `refused` · `refusedRequests` · `joinNotice`(디렉터리 요구사항), `joinContacts` · `contactMail` · `joinCards` · `contactLanOff` · `contactOutbox`(FR-MSG-018) 를 더했다. 공개 범위는 `RoomSettings.visibility` 에 있다.
- 이 필드들은 모두 `rooms.json` 의 `meta` · `room` 안에 들어가므로 main 의 `publishState`(fsync + `.bak`) 와 `readState`(깨진 파일 보관 후 `.bak` 읽기) 를 그대로 탄다. 따로 경로를 만들 필요가 없다.
- run 이 새로 만든 `directory.json`(받은 공개 방 목록) 은 `publish` 로 쓰므로 main 의 AC-1 fsync 는 적용되지만 `.bak` 은 없다. 이 파일은 연락처가 다시 보내 주는 캐시다(연결될 때 스냅샷 교환). 깨지면 빈 목록으로 시작하고 다음 연결에서 다시 채워지므로 그대로 둔다.
- 결론: `RoomStore` 인터페이스에 양쪽 메서드(`readDirectory` · `writeDirectory` 와 `listLogRooms`) 를 모두 둔다.

### 2.2 `roomService.ts` — 로그로 방 다시 만들기(A) 와 run 의 상태

main 의 `rebuildUnlistedRooms` 는 `rooms.json` 에 없는 방을 기록 파일로 다시 만든다. 기록에 남지 않는 run 의 상태는 아래처럼 다룬다.

| run 상태 | 다시 만든 방에서 | 조치 |
|---|---|---|
| `meta.settled` (붙여넣기를 끝낸 메시지) | `rebuildRoomFromLog` 가 만든 meta 에는 없다. `settledOf` 는 `pasted` 로 대신 읽지만, run 의 주석은 「모든 record meta 에 `settled` 가 있다」를 전제로 한다. | 바꾸지 않는다. 다시 만든 방은 `replanAfterStart` 에 들어가지 않고, `pasted` 에 기록 전체(최근 2,000건)가 있어 `settledOf` 의 대체 읽기로 충분하다. 다음 시작 때는 `loadedMeta` 가 `settled` 없는 저장본으로 보고 기록 전체를 끝난 것으로 채운다. 관찰할 수 있는 차이가 없어 코드를 더하지 않았다. |
| `replanAfterStart` (시작할 때 끝나지 않은 메시지를 다시 계획) | 다시 만든 방은 모든 메시지를 끝난 것으로 보므로 다시 계획할 것이 없다. | 넣지 않는다. main 의 의도(다시 붙여넣지 않음)를 따른다. |
| `settings.visibility` (공개 · 숨김) | 임시 설정(`invitePolicy: auto`) 이라 숨김으로 읽힌다. | main 의 `roomCopy` 가 `settings` 를 통째로 보내고 `adoptAfterRebuild` 가 run 의 `checkSettings`(visibility 를 받아들임) 로 거르므로, 첫 구성원 동기화 때 공개 범위가 돌아온다. 그 동기화가 기존 경로로 `announceIfChanged` 를 거치므로 연락처에게 다시 알린다. 병합한 그대로 동작해 코드를 바꾸지 않고 테스트로 고정했다. |
| `meta.refused` (내보낸 사람: 다시 초대받기 전까지 거부 · 알리지 않음) | 사라진다. 그대로 두면 내보낸 사람이 공개 방 목록에서 다시 들어올 수 있다. | 기록의 `removed` 이벤트로 다시 만든다(`invited` 이벤트가 오면 지운다, `continued` 이벤트에서 비운다). 보관 PC 의 meta 에만 넣는다. `rebuildRoomFromLog` 에서 처리한다. |
| `meta.refusedRequests` · `joinNotice` · `joinContacts` · `contactMail` 등 | 기록에 남지 않는다. | 되살리지 않는다. 거절 표시는 사라지지만 다시 요청할 수 있을 뿐이고, 새 사람의 연락처 요청은 `sent` 가 아니면 다시 보내진다. 한계로 남긴다. |

- `start()`: run 의 `this.directory = await this.deps.store.readDirectory()` 와 main 의 `await this.rebuildUnlistedRooms()` 를 모두 둔다.
- 필드: run 의 `mailAcks` 와 main 의 `removalFailLogged` 를 모두 둔다.
- 동기화 호출: run 의 `mailAck` 와 main 의 `copy` 를 같은 인자에 함께 싣는다.
- `checkSettings`: run 판(visibility 포함) 을 쓰고 main 의 `roomCopy` 를 그 앞에 둔다.
- `reconcileSessions` 의 제거 로그(B) 는 자동 병합되었다. run 의 재시도 큐와 같은 함수를 건드리지 않는다.

### 2.3 `testHarness.ts`

양쪽이 같은 `logs: Rec[]` 필드와 `log` 연결을 따로 더했다. run 판이 그 위에 `beforePaste` · `clockSkewMs` 와 FR-MSG-018 필드를 더 가지므로 run 판을 쓴다. main 의 테스트가 읽는 `server.logs` 는 그대로 있다.

### 2.4 `50.messenger.srs.md` — 요구사항 번호 두 곳이 겹침

1. **FR-MSG-017**: main 은 「정전으로 저장 파일이 깨져도 방을 잃지 않는다」, run 은 「공개 방을 연락처에게 알리고 방 목록에서 바로 참여한다」(#265) 를 같은 번호로 만들었다. 두 블록을 따로 세운 뒤 중복 ID 복구 절차로 run 의 블록을 **FR-MSG-020** 으로 바꾼다.
2. **FR-MSG-004 AC-6**: main 은 AC-6 에 `[AgentDetect]` 로그를, run 은 AC-6..AC-12 에 붙여넣기 재시도(#268) 를 넣었다. run 의 7개는 코드 61줄이 인용하고, main 의 1개는 코드 2곳(`SessionManager.ts`, `SessionManagerAgentDetectLog.test.ts`) 이 인용한다. main 의 것을 **AC-13** 으로 옮기고 그 검증 근거 VE-9 를 **VE-14** 로 옮긴다. 이미 나간 0.11.14 릴리즈 노트와 main 의 보고서는 고치지 않고, 번호를 옮긴 사실을 변경 노트에 남긴다.
3. FR-MSG-001 AC-7(B) 은 run 이 쓰지 않은 번호라 그대로 둔다.

### 2.5 `Messenger.css` — 라이트 테마(D) 와 run 의 새 규칙

main 은 `Messenger.css` 의 원색을 모두 토큰으로 옮겼고 `lightThemeTokens.test.ts` 가 CSS 에 원색이 남으면 실패한다. run 은 공개 방 목록의 새 방 표시에 원색 세 개를 썼다.

- `.msgr-new-dot { background: #a78bfa }`
- `.msgr-pill-new { color: #c4b5fd; border-color: rgba(167, 139, 250, 0.5) }`

다크 값은 그대로 두고 `tokens.css` 에 `--msgr-new` · `--msgr-new-text` · `--msgr-new-line` 을 더한 뒤 라이트 값을 붙인다. 가드 표(`REPLACED`, `LIGHT_TEXT_PAIRS`) 에도 올려 라이트 대비 4.5:1 을 검사한다.

### 2.6 `ContextMenu.css`

main 은 모바일 시트 뒤 어둡게 깔리는 색만 `var(--scrim-dialog)` 로 바꿨다. run 은 이 파일을 건드리지 않았고, 비활성 메뉴 항목은 `contextMenuModel.ts` 와 기존 스타일로 그린다. 상호작용이 없다.

### 2.7 로케일

main 은 `grid.toolbar.horizontal` 과 `settings.theme.*` 7개를, run 은 메신저 키를 더했다. 자동 병합으로 합집합이 되었다. en · ko 동기화는 `i18nGuards.test.ts` 로 확인한다.

### 2.8 기록 · 생성 파일

| 파일 | 처리 |
|---|---|
| `docs/worklog/2026-11-30.jsonl` | 양쪽 줄을 시각 순서로 모두 둔다. |
| `frontend/tsconfig.test.json` | 양쪽 테스트 등록을 모두 둔다. |
| `kiwi/.status.json` | 한쪽을 잡고 `speckiwi sync-index` 로 다시 만든다. |
| 터미널 자원 소비자 매니페스트 2개 | 손으로 합치지 않는다. main 판을 잡고 마지막에 재봉인 도구로 다시 만든다. |
| `kiwi/waves.jsonl`, `kiwi/pipeline.jsonl` | main 이 바꾸지 않아 충돌이 없다. |

## 3. 병합 뒤 확인

| 확인 | 테스트 | 결과 |
|---|---|---|
| 다시 만든 공개 방이 첫 구성원 동기화 뒤 다시 공개되고 연락처에게 알려진다 | `roomService.test.ts` 「FR-MSG-017 AC-4, FR-MSG-020 AC-1 AC-4」 | 병합한 그대로 통과 |
| 정전 전에 내보낸 연락처가 다시 만든 방에서도 거부된다 | `roomService.test.ts` 「FR-MSG-017 AC-4, FR-MSG-020 AC-9」 | 병합 직후 실패, `roomRebuild.ts` 수정 뒤 통과 |
| 다시 만든 방이 첫 동기화로 공개 범위까지 되찾는다 | main 의 「a rebuilt host takes the name, the settings …」 | 기대값에 `visibility: 'public'` 을 더해 통과 |
| 새 공개 방 표시가 라이트 테마 토큰을 쓴다 | `lightThemeTokens.test.ts` | 병합 직후 실패, 토큰 3개를 더한 뒤 통과 |
