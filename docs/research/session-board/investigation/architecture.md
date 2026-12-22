# 세션 보드 1단계 — 모듈 배치와 위험 (Task B)

> 근거: 같은 폴더의 `code_context.json`(file:line). 추정은 **(추정)** 으로 표시한다.
> 범위: PRD `docs/prd/2026-12-22.session-board-stage1.prd.md` 의 #418~#424. 화면(#425~#427)은 범위 밖이다(PRD-56).

## 1. 기존 패턴에서 가져올 것

| 필요 | 따를 기존 코드 |
|---|---|
| DB 열기, 실패 시 기능만 끔 | `openDecisionDatabase`·`prepareSchema` (`decision/decisionDatabase.ts:228-283`), `memoryDatabase.ts:106-152` |
| 기능 시작·종료 | `startDecisionFeature` (`decision/decisionFeature.ts:56-94`), `index.ts:1863-1874`, 종료 `index.ts:487-499` |
| 탭 닫힘·주기 대조 | `onTabsRemoved` (`WorkspaceService.ts:179-192`), 역할 sweep의 「두 번 연속 없으면」 규칙 (`RoleRegistry.ts:215-227`, `memoryFeature.ts:166-182`) |
| MCP 도구 모듈 | `McpMemoryTools.ts`·`McpDecisionTools.ts` 의 `*_TOOL_NAMES / _SCHEMAS / _DESCRIPTIONS / is* / call*` + 도구→범위 표 |
| REST | `createRoleRoutes` (저장소가 없으면 503, `routes/roleRoutes.ts:14-34`), 마운트 `index.ts:1164-1182` |
| WS | `broadcastAll` 콜백 주입 (`index.ts:1857`). 250ms 묶음 도우미는 없다 → 새로 만든다 |
| 바쁨 판정 | `decisionTerminalSignals`·`decisionHoldReasons` (`decisionDelivery.ts:73-113`), 사실 수집 `readDecisionTerminal` (`index.ts:831-846`) |
| hook 설치 | `installClaudeRelay`·`uninstallClaudeRelay` (`usage/claudeUsageRelay.ts:447-506`), 폴더 순회 `usageSources.ts:300-320`, 켜짐 값 저장 `UsageLimitsService.ts:121-168` |

## 2. 제안 모듈 배치

새 폴더 `server/src/services/sessionBoard/` 에 둔다. 의존 방향은 안쪽(저장소·규칙)으로만 둔다. 저장소 모듈은 `SqliteDatabase` 만 알고, 터미널·WS·MCP 를 모른다.

### 2.1 새 파일

| 파일 | 책임 | 이슈 |
|---|---|---|
| `sessionBoard/sessionsDatabase.ts` | `data/sessions.db` 열기. busy_timeout, `user_version`, 모르는 표 거부, WAL, **`synchronous=NORMAL`**(지금 서버에 쓰는 곳이 없다), 단계별 이관. 절대 throw 하지 않음 | #418 |
| `sessionBoard/sessionMetaStore.ts` | `projects`, `session_meta`, `board_history`, `session_key_lineage`. 쓰기 우선순위(user > supervisor > self > system)와 「담당·목표는 하위 세션이 못 바꿈」을 순수 함수로 | #418 |
| `sessionBoard/sessionReportsStore.ts` | `session_reports`, inbox 목록·본문·읽음·처리함 | #419 |
| `sessionBoard/reportRouting.ts` | 리드·코디네이터 앞 메시지 판정: 보관 + 한 줄 알림(800자 초과) / 원문(이하, 보관도 함). 바쁠 때 묶기, `blocked` 는 즉시. 터미널 신호는 포트로 받는다 | #419 #420 |
| `sessionBoard/leadInputMetrics.ts` | 리드 입력 건수·문자 수를 보낸 세션·시간대별로 집계(본문 없음). 진단 REST 와 로그 | #424 |
| `sessionBoard/deltaBroadcaster.ts` | 바뀐 행만 모아 250ms 마다 한 번 `broadcast` | #418 |
| `sessionBoard/sessionBoardFeature.ts` | 위를 묶어 `{ok:true, service, close}` / `{ok:false, reason}` 반환. `onTabsRemoved` → `closed_at`, 주기 대조(키 교체 감지·90일/2,000건 정리), 바쁨 해제 대기 tick | #418 #420 |
| `sessionBoard/claudeCompactHook.ts` | SessionStart(compact) hook 스크립트 설치·제거. 기본은 설치하지 않음(PRD-65). 켜짐 값은 config.json5 가 아닌 별도 파일에 둔다(3.1 참조) | #423 |
| `McpBoardTools.ts` | `session.set_progress`, `session.assign`, `session.board`, `session.inbox` 의 이름·스키마·설명·범위 표·호출 | #419 #421 #422 |
| `routes/sessionMetaRoutes.ts` | `/api/session-meta`, `/api/projects`, 진단 집계 한 경로. 기능이 꺼지면 503 | #418 #424 |

### 2.2 바꿔야 하는 기존 파일

| 파일 | 바꿀 곳 | 봉인 |
|---|---|---|
| `server/src/index.ts` | 기능 시작(`:1863` 뒤), 종료(`:492-499`), 라우트 마운트(`:1172-1182`), MCP deps 주입(`:2390-2396`), 보드용 터미널 신호 읽기(`readDecisionTerminal` 재사용) | **봉인** |
| `server/src/services/McpToolService.ts` | deps 타입(`:140-156`)에 보드 포트, 도구 이름(`:284-310`), `open_agent` 스키마(`:425-432`), `whoami`(`:1050-1074`), 디스패치(`:1010-1042`), `sendToRole`(`:1377-1403`)·`handleReplyToLeader`(`:1605-1658`) 를 보고함 포트로, 다음 행동 문구(`:1413-1446`), 안내문(`:201-230`), 설명 표(`:3269-3310`) | **봉인** |
| `McpManagementTools.ts` | `terminal.create` 스키마(`:148-157`)·처리(`:337-347`)에 project/duty/goal | 아님 |
| `AgentLifecycleService.ts` | `goal` → 이미 있는 `kickoffPrompt`(`:282`). 스키마만 막고 있다 | 아님 |
| `McpSecurityContract.ts` | `mcp:board.read`·`mcp:board.write` 를 `DEFAULT_MCP_SCOPES`(`:90-118`)에 | 아님 |
| `McpFederation.ts` | 보드 도구를 `LOCAL_ONLY_TOOLS`(`:32-48`)에 | 아님 |
| `SessionSnapshotService.ts` | `SessionSnapshotDeps`(`:226-246`)에 선택 콜백 `onTabReplaced(oldTabId, newTabId)`, `restoreOne` 의 새 탭 분기(`:1370-1380`)에서 호출 | 아님 |
| `frontend/src/services/apiErrorMessages.ts` + `frontend/public/locales/messages.{en,ko}.json` | 새 라우트의 오류 코드 | 아님 |

`SessionManager.ts`, `WsRouter.ts`, authority 핀 파일은 바꾸지 않는다.

### 2.3 주입 방식

- `index.ts` 가 `startSessionBoardFeature({ file, workspaces, broadcast, terminal: { read }, now, every })` 를 부른다. 결과가 `ok:false` 면 보드 포트를 `undefined` 로 넘긴다.
- `McpToolService` 는 `deps.sessionBoard?` 하나만 안다. `undefined` 면 지금 동작 그대로(메시지 원문 전달, PRD-6).
- 보고함 판정(`reportRouting`)은 `McpToolService` 밖에 둔다. `sendToRole`·`handleReplyToLeader` 는 「보관했으니 이 한 줄만 보내라」 또는 「원문을 보내라」 답만 받는다. 실제 입력은 지금처럼 `deliverMcpMessage` 를 탄다(서브에이전트 보류 장치 유지).

## 3. 주요 위험

### 3.1 봉인·핀 파일

1. **소비자 매니페스트 봉인**: `index.ts`·`McpToolService.ts` 가 `terminal-resource-consumer-manifest.current.json` 의 `sourceHashes` 에 있다. 두 파일을 바꾸면 `npm run check:consumer-manifest` 가 빨개진다. 재봉인은 모든 수정이 끝난 뒤 커밋 직전에 **한 번** 한다(CLAUDE.md 「재봉인은 커밋 직전에」). 병렬 그룹이 이 두 파일을 동시에 고치면 봉인이 계속 깨진다 → 파일마다 주인을 한 그룹으로 정한다(4장).
2. **설정 칸을 추가하면 봉인 파일 여섯 곳이 바뀐다**: `memory.enabled` 와 같은 길(`config.schema.ts`, `SettingsService.ts`, `RuntimeConfigStore.ts`, `settings.types.ts`, `frontend/src/types/settings.ts`, `settingsDraftHelpers.ts`)은 모두 봉인 대상이고 `settingsInventory.json` 도 고쳐야 한다. hook 켜짐 값은 `usage-limits.json` 의 `claudeCollection` 처럼 별도 JSON 에 두는 편이 봉인 범위를 줄인다. 다만 PRD-51 은 「설정에서 켜고 끈다」이고 화면은 2단계라, **켜는 경로(REST 만인지, 설정 화면인지)는 결정이 필요하다.**
3. **이름 충돌 (추정)**: 두 파일이 봉인된 이유는 `maxEntries` 가 `resourceLimits.snapshots.maxEntries` 와 이름이 겹쳐서다(`TerminalResourcePolicyConsumerRegistry.test.ts:808-809`). 새 코드에 resourceLimits 잎과 같은 속성 이름(예: `maxEntries`)을 쓰면 `TerminalResourcePolicy.test.ts` 가 미등록 호출 지점으로 볼 수 있다. 다른 이름(`retentionRows` 등)을 쓴다.
4. **authority 핀**: `terminalFairnessCharacterization.ts`, `fairSchedulerAuthorityLocator.ts`, `wsSendPolicy.ts`, `WsRouter.ts`, `TerminalResourcePolicy.ts`, `TerminalResourcePolicyCanary.ts`(`FairSchedulerAuthorityGenerationPin.test.ts:24-31`). 그리고 #418 이 `SessionManager.ts` 를 금지한다. WS 는 기존 `broadcastAll` 만 쓴다.

### 3.2 소스 텍스트를 읽는 테스트

| 테스트 | 걸리는 변경 |
|---|---|
| `decisionDelivery.test.ts:141-164` | `index.ts` 의 `.onTabUpdated(` 는 정확히 하나. 보드가 탭 이벤트가 필요하면 그 콜백 **안에** 한 줄을 더하고, 결정 재시도 줄의 정규식 모양은 그대로 둔다. 가능하면 `onTabsRemoved`·tick 으로 대신한다 |
| `apiErrorMessages.test.ts:20-60` | `routes/` 의 새 파일은 자동으로 읽힌다. `code: 'X'` 마다 프런트 `API_ERROR_KEYS` 와 en/ko 카탈로그가 필요하다 |
| `asyncFileProcessing.test.ts:13-37` | `WorkspaceService.ts`·`SessionSnapshotService.ts` 에 동기 fs 나 `DatabaseSync` 를 넣으면 실패한다. DB 접근은 `sessionBoard/` 안에만 두고 스냅샷 쪽은 콜백만 부른다 |
| `McpMemoryTools.test.ts:300-315` | `index.ts`·`McpToolService.ts` 에 승인 흐름 문자열(`USER_APPROVAL_REQUIRED` 등)을 쓰지 않는다 |
| `FileServiceWrite.test.ts:818-865` | `index.ts` 의 body parser 위치를 옮기지 않는다 |
| `McpServerInstructionsLength.test.ts:49-54` | 안내문은 별칭 접미사 포함 4,096자 이하. 지금 기본 문장만 2,293자다. #422 문장은 약 1,000자 안쪽으로 잡는다 **(추정: 별칭 접미사 길이는 측정하지 않음)** |

### 3.3 동작 위험

1. **생성 권한이 막혀 있다**: `session.open_agent` 는 `mcp:session.open` 이 필요한데 세션 범위·고정 키 범위 어디에도 없다(`McpSecurityContract.ts:90-138`, `McpToolService.ts:2122`). `terminal.create` 는 고정 키 전용 `mcp:terminals.write` 다. 리드가 생성 인자로 프로젝트·담당·목표를 주는 흐름(#421)이 실제로 어느 경로로 도는지 확인해야 한다.
2. **바쁨 해제 이벤트가 없다**: running→idle 은 WS 로만 나간다(`SessionManager.ts:2356-2371`). 묶은 알림을 「작업이 끝나면」 내려면 tick 으로 다시 읽어야 한다. MCP 보류 tick(2초, `index.ts:677`)과 결정 backstop(30초)이 참고값이다.
3. **키가 통지 없이 바뀌는 경로**: 중복 키 재생성(`WorkspaceService.ts:1132-1156`), 빈 키 재생성(`:1077-1097`), 스냅샷의 새 탭(`:617` 무작위 키). 앞의 둘은 `tab_id` 가 같으므로 주기 대조에서 「같은 tab_id, 다른 키」로 잡는다.
4. **hook 이 자기 세션을 아는 방법**: `BUILDERGATE_MCP_SESSION_KEY`·`BUILDERGATE_MCP_TOKEN` 은 `open_agent` 로 띄운 세션에만 있다(`AgentLifecycleService.ts:662-678`). 손으로 연 탭에 넣으려면 `WorkspaceService.addTab` 이 키를 먼저 만들어 `envPatch` 로 넘겨야 하고, 재시작 경로(`:840`, `:1792`)도 같이 바꿔야 한다. 또 hook 스크립트는 에이전트 CLI 가 아니므로 FR-MCP-026 호출자 판정으로는 인증되지 않을 가능성이 높다 **(추정)**. PRD-63 대로 「환경 변수가 없으면 아무것도 넣지 않음」으로 두면 1단계는 `open_agent` 세션만 지원한다.
5. **memory.db 의존**: 리드·코디네이터 판정은 memory.db 의 역할 표에서 온다. memory.db 가 꺼지면 `to: lead` 가 이미 실패하므로(`McpToolService.ts:1384-1386`) 보고함 경로도 `reply_to_leader` 만 남는다.

## 4. 병렬 작업 묶음

먼저 **0단계(직렬, 작음)**: `sessionBoard/types.ts` 에 포트·레코드 타입(진행 상태 enum, 출처 enum, `SessionBoardPort`, `ReportRoutingPort`, `TerminalSignalsPort`)을 정한다. 이후 묶음은 이 타입만 공유한다.

| 묶음 | 파일(이 묶음만 고친다) | 이슈 |
|---|---|---|
| **A. 저장소** | `sessionBoard/sessionsDatabase.ts`, `sessionMetaStore.ts`, `sessionReportsStore.ts`, `leadInputMetrics.ts` + 각 `*.test.ts` | #418 #419 #424 (표·규칙) |
| **B. MCP 표면** | `McpBoardTools.ts`(새), `McpToolService.ts`, `McpManagementTools.ts`, `McpSecurityContract.ts`, `McpFederation.ts`, `AgentLifecycleService.ts` + 테스트 | #421 #422, #419 의 도구 쪽 |
| **C. 런타임 연결** | `sessionBoard/reportRouting.ts`, `deltaBroadcaster.ts`, `sessionBoardFeature.ts`, `routes/sessionMetaRoutes.ts`, `SessionSnapshotService.ts`, `index.ts`, 프런트 `apiErrorMessages.ts` + 카탈로그 + 테스트 | #418 수명·복원·REST·WS, #420, #424 노출 |
| **D. hook** | `sessionBoard/claudeCompactHook.ts`, hook 스크립트 원본, 켜짐 값 저장 모듈 + 테스트. `index.ts` 연결은 C 가 한다 | #423 |

- 봉인 파일 주인: `McpToolService.ts` 는 B, `index.ts` 는 C 만 고친다. 재봉인은 통합 후 한 번.
- A 와 D 는 기존 파일을 건드리지 않으므로 B·C 와 동시에 돌 수 있다. B·C 는 A 의 실제 구현 대신 0단계 타입과 가짜 포트로 테스트한다.
- **(추정)** 묶음 수는 사용자 지시(서브에이전트 최대 2개)를 따르면 A+D 와 B+C 두 줄이 현실적이다. 그 경우 `index.ts` 와 `McpToolService.ts` 가 같은 줄에 있으니 충돌이 없다.
