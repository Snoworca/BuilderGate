# 결정 요청(Decision Request) 기술 조사

- 조사일: 2026-12-02, 기준 커밋: `f16a2c05` (main)
- 방식: 읽기 전용. 서버 기동·빌드·테스트는 하지 않았다. 아래 "추측" 표시는 코드로 확인하지 못한 내용이다.
- 경로는 저장소 루트(`/home/beom/work/git/BuilderGate`) 기준이다. 행 번호는 이 커밋의 값이며 곧 바뀔 수 있다.

## 0. 한눈에 보는 결론

| 요구 | 기존 구조에서 쓸 것 | 새로 만들 것 |
|---|---|---|
| MCP 도구로 요청 등록 | 도구군 모듈 관례(`McpTodoTools.ts`) + `McpToolService` 등록 4곳 | `McpDecisionTools.ts`, scope `mcp:decisions.read/write` |
| 화면에 띄우기 | `broadcastAll` WS 이벤트 + `registerAppEventHandler`, `WindowDialog`(modeless), pop-out | `decisions:changed`/`decision:open` 이벤트, 결정 창 컴포넌트 |
| 접근 주소 | 없음(SPA 에 URL 라우팅이 없다) | `?decision=<id>` 같은 딥링크 처리, 웹 포트 origin 계산 |
| 터미널에 입력 | 메신저의 bracketed paste 경로(`buildRoomPaste` + `submitWithSeparateEnter`) | 결정 전용 gateway source, 결과 텍스트 포맷터 |
| 입력 대기까지 보류 | 메신저의 paste 큐·재시도, `AgentAwaitingInputTracker`, replay 거부 | "에이전트가 일하는 중" 판정(현재 서버 API 로는 불완전) |
| 저장 | `nodeSqlite.ts` + `memoryDatabase.ts` 관례, `./data` | `data/decisions.db`(+ 문서 디렉터리) |
| 마크다운·mermaid | `mermaid-render.ts`(strict), 미사용 의존성 `react-markdown`·`remark-gfm` | 읽기 전용 마크다운 렌더 컴포넌트 |

## 1. MCP 도구 등록 방식

### 1.1 도구군 모듈의 관례
`server/src/services/McpTodoTools.ts` 가 가장 작은 본보기다.
- 이름 배열 `MCP_TODO_TOOL_NAMES`(:9-15), JSON Schema 표 `MCP_TODO_TOOL_SCHEMAS`(:21-65, `additionalProperties: false`), 설명 표(:67-73), 도구별 필요 scope 표 `REQUIRED_SCOPE`(:75-81), 판별 함수 `isMcpTodoTool`(:83), 진입 함수 `callMcpTodoTool`(:88-99).
- 진입 함수는 scope 검사 → 서비스 부재 검사(`MCP_TODO_CONTROL_UNAVAILABLE`) → dispatch → 도메인 예외를 `{ ok:false, code }` 로 변환한다(:89-98). 예외를 밖으로 던지지 않는다.
- 도구는 서비스 인터페이스의 일부만 받는다: `McpTodoControl = Pick<TodoService, ...>`(:7). 창(REST)과 MCP 가 같은 서비스를 거친다.

### 1.2 `McpToolService.ts` 에 등록하는 네 곳
1. import (:53-60)
2. `BUILDERGATE_MCP_TOOL_NAMES` 에 전개(:257-281, todo 는 :274)
3. `TOOL_SCHEMAS` 에 전개(:441-448, todo 는 :443). `tools/list` 는 `withServerProperty(name, TOOL_SCHEMAS[name])` 로 스키마를 낸다(:890).
4. 설명 표에 전개(:3143-3150), 그리고 호출 분기 `default:` 안에 `if (isMcpXxxTool(name)) return withAudit(...)`(:964-988).
- 서비스 주입은 `McpToolServiceDeps`(:88~)에 `decisionControl?` 을 더하고 `server/src/index.ts` 조립부(:2126-2150 부근, `todoControl: todoService`)에 넣는다.
- 감사 기록에 본문을 넣지 않는 선례: memory 도구는 id 만 남긴다(:976-981, OBS-MEM-001). 결정 요청 본문(마크다운)도 감사 로그에 넣지 않는 편이 맞다.

### 1.3 scope
- 세션 에이전트 기본 scope: `DEFAULT_MCP_SCOPES`(`McpSecurityContract.ts`:90-115). 고정 접근 키 scope: `FIXED_MCP_ACCESS_KEY_SCOPES`(:116-135).
- memory·roles 는 "작성자를 댈 수 없다"는 이유로 고정 키에 주지 않았다(:107-108 주석, SEC-MEM-002). 결정 요청도 **요청자 세션이 필수**이므로 같은 논리로 세션 scope 에만 넣는 것이 자연스럽다(설계 판단, 확정 필요).
- 제안: `mcp:decisions.read`(get·list), `mcp:decisions.write`(request·explain·cancel).

### 1.4 호출자 세션 식별
- `mcpCallerSession.ts`: loopback 연결의 클라이언트 포트 → OS 연결표(`ss -Htnp` / `netstat -ano`)로 PID → 부모 프로세스를 거슬러 올라가 PTY 셸을 찾고 그 세션의 `sessionKey` 를 얻는다(:44-65, :96-118). loopback 이 아니면 식별하지 않는다(:48).
- 그 결과로 세션에 묶인 actor 토큰이 발급되고, 도구 핸들러는 `actor.sessionKey` 를 읽는다(예: `todoAuthorOf`, `McpToolService.ts`:1687-1692). **호출 인자에서 세션을 받지 않는다**(FR-TODO-001 AC-7 관례).
- 세션에 묶이지 않은 호출(고정 키)은 `actor.sessionKey` 가 비어 있고, todo 는 그때 작성자를 `MCP` 로 적는다(:1689). 결정 요청은 이 경우 "결과를 입력할 세션이 없다"가 되므로 거부하거나 `targetSessionKey` 인자를 요구해야 한다(미해결 질문 Q3).

### 1.5 제안하는 도구군
| 도구 | 용도 | scope |
|---|---|---|
| `buildergate.decision.request` | 결정 요청 등록, id·주소 반환 | write |
| `buildergate.decision.get` | id 로 원본 문서·상태·사용자 선택 조회(컴팩션 뒤 재확인) | read |
| `buildergate.decision.list` | 미결정/전체 목록 | read |
| `buildergate.decision.cancel` | 요청 철회 | write |
| `buildergate.decision.explain` | 「더 자세히」 질문에 대한 설명을 항목에 덧붙임(§11) | write |

## 2. HTML 뷰어와 open_html, 창 구조

### 2.1 open_html 의 실제 경로
1. `buildergate.editor.open_html`(스키마 `McpManagementTools.ts`:217-224, scope `mcp:editor.open` :264).
2. `openInEditor`(:391-455): 대상 터미널을 정하고(세션 에이전트는 자기 터미널만, `resolveEditorTerminal` :503-517), `html` 텍스트가 오면 **세션 작업 폴더의 `.buildergate/mcp-docs/<시각>-<제목>.html`** 로 저장한다(:430-439, 파일명 `docFileName` :478-495).
3. `control.openEditor({workspaceId, terminalId, filePath, kind, view})`(:447-451) → `McpWorkspaceControl.ts`:108 에서 `broadcast('editor:open', request)` → `WsRouter.broadcastAll`.
4. 프런트: `useWorkspaceManager.ts`:327 이 `editor:open` 을 받아 편집기에 넘기고, `editorRemoteOpen.ts` 가 "그 터미널을 모르면 무시, 다른 워크스페이스면 전환 후 열기"를 정한다(`planEditorRemoteOpen`).
5. 렌더링: `POST /api/sessions/:id/files/html-view`(JWT)로 토큰을 받고 `GET /api/html-view/<token>/<path>` 를 sandbox iframe 으로 띄운다(`htmlViewRoutes.ts`:1-8, :16-17 CSP `sandbox allow-scripts allow-forms allow-modals allow-popups`, 불투명 origin). 토큰은 메모리에만 있고 30분 idle 로 만료된다(`HtmlViewTokenStore.ts`:40).

### 2.2 결정 요청에 그대로 쓸 수 없는 이유
- open_html 은 **세션 폴더의 파일**을 여는 편집기 기능이다. 결정 요청은 문서를 BuilderGate 데이터 디렉터리에 두어야 하고(요구), 세션이 사라져도 열려야 한다. html-view 토큰은 `sessionId` 와 세션 폴더 root 에 묶인다(`HtmlViewTokenStore.ts`:18-25).
- sandbox iframe 은 불투명 origin 이라 앱 API 를 사용자 자격으로 부를 수 없다(의도된 격리). 「결정하기」는 인증된 API 호출이 필요하므로, 결정 화면은 iframe 속 HTML 이 아니라 **앱 본체의 React 컴포넌트**여야 한다. 이는 "에이전트는 HTML 을 쓰지 않고 BuilderGate 가 그린다"는 요구와도 맞는다.
- 재사용할 것은 통지 방식(broadcast → 프런트가 창을 연다)과 창 틀이다.

### 2.3 서버→프런트 통지
- `WsRouter.broadcastAll(event, data)` 가 공통 수단이다. 사용처: `todos:changed`(`index.ts`:1695), `messenger:changed`(:1956 외), `tab:updated`(:2538), `editor:open`.
- 프런트 수신은 두 갈래다. (a) 워크스페이스 핸들러 표(`useWorkspaceManager.ts`:325~, `editor:open` 만 특수하게 얹혀 있다) (b) `registerAppEventHandler`(`useTodos.ts`:21, `todos:changed`). **새 기능은 (b) 를 쓴다.** 관례는 "변경 통지만 보내고 내용은 REST 로 다시 읽는다"(`useTodos.ts`:1-2, 100ms debounce)이다.
- WS 메시지 타입 목록은 `frontend/src/types/ws-protocol.ts`:1050-1070 에 있다. 추측: 앱 이벤트(`todos:changed`)는 이 union 에 없을 수 있으니 구현 때 등록 방식을 확인한다.

### 2.4 모달리스 창과 pop-out
- `WindowDialogProps`(`components/dialog/types.ts`:23-40): `dialogId`, `mode: 'modal'|'modeless'`, `defaultRect`, `minSize`, `persistGeometry`, `fitContent` 등. 스택은 `dialogStack.ts`(`raiseDialogById` :160).
- pop-out: `components/popout/popoutStore.ts`(`popOutWindow` :114, `dockWindow` :210, `returnToPage` :220), 규칙은 `popoutModel.ts`(FR-UIDS-028; 터치 기기에서는 버튼 없음 :22-31). 편집기(#332, FR-MDE-036)·파일 탐색기(#322)·Git·메신저 창이 이미 쓴다. #334 는 FR-UIDS-032(꺼낸 창의 기능 버튼으로 되돌리기).
- pop-out 은 `window.open` 한 빈 문서에 React 노드를 옮기는 방식이다(`popoutDocument.ts` `preparePopupDocument` :31). **별도 URL 로 여는 페이지가 아니다.**

### 2.5 "도구가 접근 주소를 돌려준다"의 현실
- 프런트에 URL 라우팅이 없다. `location.search`/`react-router` 사용처가 0건이다(`frontend/src` 검색: `URLSearchParams` 는 API·WS URL 조립에만 쓰인다). 주소로 결정 화면을 열려면 **딥링크 처리를 새로 만들어야 한다**(예: `https://<host>:<웹포트>/?decision=<id>` → 로그인 뒤 그 창을 연다).
- origin 계산: MCP 도구가 돌려주는 기존 URL 은 **MCP 리스너의 origin** 이다(`McpToolService.ts`:923 `request.origin ?? deps.mcpOrigin()`, `index.ts`:2133-2140, `McpFileUploadTools.ts`:42). 결정 페이지는 **웹 포트**(2002/2222)로 가야 하므로 그 값을 쓸 수 없다. 웹 포트·스킴·공개 호스트를 아는 조립 지점을 새로 두어야 한다. 추측: 역방향 프록시나 원격 접속에서는 서버가 자기 공개 주소를 정확히 알 수 없으므로, 응답에 `urlPath`(상대 경로)와 `url`(추정 절대 주소)을 함께 주는 편이 안전하다.
- 에이전트에게 주소가 꼭 필요한가: 사용자는 BuilderGate 화면 안에서 창이 자동으로 뜨는 것으로 충분하다. 주소는 (a) 에이전트가 터미널에 안내 문구로 찍는 용도 (b) 다른 기기에서 여는 용도다. 주 경로는 WS 통지, 주소는 보조로 본다(설계 판단).

## 3. 터미널에 텍스트를 입력하는 경로

### 3.1 공통 관문
- 모든 비-WS 입력은 `createSessionInputGateway`(`SessionInputGateway.ts`:81)의 `submitInput` 을 거쳐 `sessionManager.writeInput` 에 닿는다. source 목록은 :33-45 에 열거돼 있다(새 source 를 더하려면 이 목록과 소비자를 본다).
- 거부 사유: replay/화면 복구 중이면 `INPUT_REJECTED_REPLAY_PENDING`(:131-134, `replayPolicy: 'reject'` 일 때), Enter 정책 위반 `INPUT_REJECTED_ENTER_POLICY`, 세션 소멸 `TARGET_SESSION_GONE` 등(:12-31).

### 3.2 MCP message.send 경로는 여러 줄에 맞지 않는다
- Enter 정책(`evaluateEnterPolicy` :212-232): MCP 계열 source 에서 데이터에 CR/LF 가 있으면 **submit + `mcp:message.submit`** 일 때만 통과한다. 세션 에이전트 기본 scope 에는 `mcp:message.submit` 이 없다.
- submit 은 본문과 Enter 를 **두 번의 PTY 쓰기**로 나눈다(`submitDelivery.ts`:56-76). 대기 시간은 `baseMs 1000 + 1KB 당 50ms`, 최대 10초(:19-23, :35-37), MCP 설정에서 바꾼다(`McpControlService.ts`:86-90).
- **bracketed paste 를 쓰지 않는다.** 본문 속 줄바꿈이 그대로 PTY 에 들어가므로 TUI 에 따라 줄바꿈이 Enter 로 동작할 수 있다(추측: Claude Code 는 빠른 연속 입력을 paste 로 묶어 주지만 보장된 동작이 아니다. `submitDelivery.ts`:3-8 주석이 그 타이밍 의존성을 기록한다).
- `terminal.input` 은 한 줄만 받는다(`McpToolService.ts`:1424 `one line only`).

### 3.3 써야 할 경로: 메신저의 bracketed paste
- `createMessengerPaster`(`index.ts`:681-715): 세션의 DECSET 2004 상태를 `sessionManager.getBracketedPasteMode(sessionId)` 로 읽고 `buildRoomPaste`(`services/messenger/pasteFrame.ts`:19-26)로 `ESC[200~ … ESC[201~` 틀을 씌운다. 본문 안의 paste 표식은 제거한다(:21-22). 2004 가 꺼져 있으면 아무것도 쓰지 않고 `AGENT_NOT_READY` 를 낸다(:25).
- Enter 는 원할 때만 별도 쓰기로 보낸다(`submitWithSeparateEnter`, `delivery.submit: framed.enter`).
- 신뢰된 서버 내부 호출자로서 자기 source(`ROOM_PASTE_SOURCE`)를 쓰므로 MCP Enter 정책의 대상이 아니다(`pasteFrame.ts`:3-10).
- **"전송이 아니라 입력"** 요구는 이 경로에서 `submit: false` 로 그대로 충족된다: 텍스트는 프롬프트 입력창에 들어가고 Enter 는 사용자가 누른다. (요구 해석 확인 필요, Q1)
- 같은 방식의 브라우저 쪽 선례: 세션 composer 가 "bracketed paste 한 번 + Enter"로 보낸다(FR-CMP-003).

### 3.4 길이 한도
- MCP 요청 본문: 1 MiB(`McpNodeHttpBoundary.ts`:5 `MAX_MCP_REQUEST_BODY_BYTES`). 결정 요청 JSON 전체(마크다운 포함)가 이 안에 들어와야 한다.
- 입력 텍스트 자체에는 gateway 수준의 길이 상한이 보이지 않는다(webhook 만 `WEBHOOK_PROMPT_TOO_LARGE`). Enter 대기는 길이에 비례하고 10초에서 멈춘다.
- 추측: Claude Code 는 긴 붙여넣기를 `[Pasted text #1 +N lines]` 로 접어 보여 준다. 접혀도 내용은 전달되지만 사용자가 입력창에서 내용을 확인하기 어렵다. **결과 텍스트는 짧게(권장 수 KB 이내)** 만들고 상세는 `decision.get` 으로 읽게 하는 편이 낫다.

### 3.5 결과 텍스트 형식(제안)
컴팩션 뒤에도 뜻이 통하도록 질문과 고른 답을 함께 적고, 재조회 수단을 둔다.

```
[BuilderGate 결정 결과 · id D-42 · "배포 방식 결정"]
1. 배포 전략 → (가) 블루-그린  [권장안]
   사용자 요청: 롤백 절차를 문서에 남겨 주세요.
2. 적용할 AC → AC-3, AC-5 (2개 선택)
3. 릴리즈 이름 → "0.12.0"
원본 다시 읽기: MCP buildergate.decision.get {"id":"D-42"} · 문서 <데이터 디렉터리>/decisions/D-42.json
```
- `[from:` 로 시작하면 안 된다. 서버만 쓰는 송신자 표식이다(`McpToolService.ts`:1432, `SENDER_TAG_RESERVED`). 다른 접두를 쓴다.
- 선택지 라벨만이 아니라 **선택지 본문 요약**을 넣어야 "(가)"가 무엇이었는지 잊은 에이전트가 이해한다.

## 4. 에이전트 입력 대기 감지

### 4.1 있는 것
- `AgentAwaitingInputTracker`(FR-AITUI-024): 출력이 250ms 조용해지면(최대 1.5초) 헤드리스 화면 하단을 읽어 **선택 메뉴(choice prompt)가 떠 있는지** 판정한다(:4-6, :108-125). 결과는 `sessionManager.onAwaitingInputChange` → `WorkspaceService.applyAwaitingInput` → `tab.awaitingInput`(런타임 전용, 디스크에 쓰지 않음; `workspace.types.ts`:57-58, `WorkspaceService.ts`:944-949, :1754).
- 화면 판독 함수(`utils/agentChoicePrompt.ts`): `isAgentChoicePrompt`(:50), `showsAgentPromptOrWork`(:102 — composer·작업 줄 "esc to interrupt"·셸 프롬프트 감지), `readHeadlessBottomRows`(:154).
- AI TUI 활동 상태: `SessionManager` 의 파생 상태 `activity: 'busy'|'unknown'|'waiting_input'|'repaint_only'`(:2339), `session.status 'idle'|'running'`(:1629, :2278).
- 메신저의 보류·재시도 큐: `roomService.ts` `enqueuePaste`/`drainPastes`(:2741-2783). 일시 거부(`AGENT_NOT_READY`, `INPUT_BUSY`)는 큐 머리로 되돌리고 세션을 "parked" 로 둔 뒤 tick 이나 새 paste 때 다시 시도한다(:3353). 큐는 **저장하지 않는다**(:234).
- `AgentLifecycleService.ts` 는 follower 에이전트의 MCP 보고 상태(`agentStatus: starting/ready/busy/waiting_input…`, :395-414)를 다룬다. 에이전트가 `session.update_status` 로 스스로 알리는 값이므로 사람이 손으로 띄운 Claude Code 에는 없다.

### 4.2 판정
- **`awaitingInput` 은 "보류 해제 신호"가 아니라 오히려 "넣으면 안 되는 상태"다.** 선택 메뉴가 떠 있을 때 텍스트를 붙여넣으면 메뉴 답으로 먹힌다. 결정 결과는 **composer(프롬프트 입력창)가 비어 대기 중일 때** 넣어야 한다.
- "composer 대기"를 직접 말해 주는 공개 API 는 없다. 조합해서 만들어야 한다: (a) agent 가 foreground(`getAgentRuntimeInfo().foregroundAppId`, `SessionManager.ts`:4336-4365) (b) bracketed paste 켜짐 (c) `session.status` 가 running 아님 / activity 가 busy 아님 (d) `tab.awaitingInput` 아님 (e) replay 대기 아님. (c) 를 밖에서 읽는 선례는 `messengerAgentOf`(`index.ts`:665-674, `sessionManager.getSession(id)?.status`)다.
- 단, **Claude Code 는 작업 중에도 composer 입력을 받는다**(입력은 큐에 쌓인다). "전송이 아니라 입력"이고 Enter 를 누르지 않는다면, 작업 중에 넣어도 사용자가 제출 시점을 고른다. 그러면 보류가 필요한 경우는 선택 메뉴가 떠 있을 때, 에이전트가 foreground 가 아닐 때, replay 중일 때로 줄어든다(설계 판단, Q2). 추측: Codex 도 같은지는 확인하지 못했다.
- 재시도 큐는 메신저 것을 그대로 가져다 쓸 수 없다(`RoomService` 내부 private). 같은 모양의 작은 큐를 결정 서비스에 두되, **대기 상태를 DB 에 기록**해 서버 재시작 뒤에도 "미전달" 로 남게 한다(메신저 큐는 휘발성이다).
- 재시도 유발 지점: `onAwaitingInputChange` 콜백은 현재 하나만 등록된다(`SessionManager.ts`:1474, :4455 — 단일 콜백 대입). 결정 서비스가 같은 신호를 받으려면 `WorkspaceService` 쪽 리스너를 늘리거나 주기 tick 을 쓴다. 기존 구조 문제이므로 발견 사실만 적는다.

## 5. 저장

### 5.1 SQLite 관례
- `server/src/utils/nodeSqlite.ts`: `node:sqlite`(Node 22.5+)를 이름으로 동적 import 하고 필요한 표면만 타입으로 적는다(:1-32). `inTransaction`(:35-50, `BEGIN IMMEDIATE`). 동기 API(`DatabaseSync`)다.
- `services/memory/memoryDatabase.ts`: `openMemoryDatabase(file)` 는 **던지지 않는다**. 열 수 없으면 `{ ok:false, code, reason }` 을 돌려주고 그 기능만 꺼진다(:105-128, CON-MEM-001 AC-6). `PRAGMA user_version` 으로 스키마 버전을 관리하고(:131-152), 더 새로운 버전의 파일은 건드리지 않는다. `busy_timeout 2000`, `journal_mode WAL`.
- 위치: `path.resolve('./data/memory.db')`(`index.ts`:1700).

### 5.2 데이터 디렉터리
- 모든 상태 파일이 **`process.cwd()` 기준 `./data/`** 다: `todos.json`(`TodoService.ts`:99), `loops.json`(`LoopService.ts`:149), `workspaces.json`(`WorkspaceService.ts`:128), `memory.db`, `totp.secret`(`TOTPService.ts`:29). `BUILDERGATE_DATA` 류 환경변수는 `server/src` 에 없다. CLAUDE.md 도 "`server/data/` 아래 상태 파일은 cwd 상대 경로"라고 적는다.
- 그러므로 새 저장소도 `./data/` 아래에 둔다. 설치본은 서버 cwd 가 설치 폴더의 `server` 이다.

### 5.3 JSON 파일 서비스와 비교
| | JSON(`TodoService`, `LoopService`) | SQLite(`memory.db`) |
|---|---|---|
| 쓰기 | 파일 전체를 원자적 교체(`publishStoreAtomically`, `TodoService.ts`:102) | 행 단위 트랜잭션 |
| 조회 | 메모리의 배열 | 색인·조건 조회 |
| 적합 | 수십~수백 건, 통째로 읽는 목록 | 이력이 쌓이고 상태로 거르는 기록 |
- 결정 요청은 이력이 계속 쌓이고(요청·선택·질문/답변·전달 시도), "미결정만" 같은 조건 조회가 주 용도이며, 요구가 "DB 에 기록"이다. **SQLite 가 맞다.**

### 5.4 어디에 둘 것인가(제안)
- **새 파일 `data/decisions.db`** 를 권한다. `memory.db` 에 테이블을 더하면 (a) memory 기능의 on/off·"열 수 없으면 memory 만 끈다"는 격리(CON-MEM-001)와 얽히고 (b) memory 검색 워커가 같은 파일에 자기 연결로 쓴다(`memory/search/searchStore.ts`:1) (c) 스키마 버전을 두 기능이 공유하게 된다.
- 문서 원본: `data/decisions/<id>.json`(요청 JSON 그대로) — "문서는 데이터 디렉터리에 모아 둔다" 요구. DB 에는 그 경로와 해시를 적는다. 대안: 본문도 DB TEXT 열에 두고 파일은 두지 않는다(단순하지만 "경로로 다시 읽기"가 MCP 조회로만 가능해진다). 에이전트가 파일을 직접 읽게 하려면 파일이 필요하다. 다만 서버가 Windows, 에이전트가 WSL 에 있으면 경로 표기가 달라진다(§10 위험 R6).
- 테이블 초안(추측이 아니라 제안):
  - `decision_requests(id, title, status[pending|decided|cancelled], requester_session_key, requester_alias, requester_tab_id, workspace_id, workspace_name, cwd, doc_path, doc_hash, created_at, decided_at, delivered_at, delivery_state[none|waiting|delivered|failed], delivery_target_session_key)`
  - `decision_items(request_id, item_no, form_type[single|multiple|text], …)` — 또는 문서 JSON 에서 읽고 DB 에는 답만 저장
  - `decision_answers(request_id, item_no, selected_option_ids JSON, text, note)`
  - `decision_explanations(id, request_id, item_no, question, asked_at, answer_md, answered_at, state)` (§11)
- 조립: `memoryFeature.ts` 처럼 "열기 → 서비스 → MCP 연결"을 한 모듈로 묶고 실패 시 기능만 끈다(`MCP_DECISION_STORE_UNAVAILABLE`).

## 6. 세션 식별의 지속성

| 식별자 | 만들어지는 곳 | 서버 재시작 뒤 | 탭 재시작(restartTab) 뒤 | 탭을 닫으면 |
|---|---|---|---|---|
| `tab.id` | `addTab` 에서 uuid(`WorkspaceService.ts`:611) | 유지(`workspaces.json`) | 유지 | 소멸 |
| `tab.sessionKey` | `createStableSessionKey()` → `sess_<uuid>`(:615, `McpSessionRegistryContract.ts`:117-120). 없는 탭은 로드 때 `sess_<tabId>` 로 채운다(:1078-1079) | 유지 | 유지(:824-826) | 소멸 |
| `sessionId`/`currentSessionId` | PTY 세션마다 새로 | 바뀜(PTY 가 새로 뜬다) | 바뀜, 이전 값은 `previousSessionIds`(:826) | 소멸 |
| `workspaceId` | 워크스페이스 생성 시 | 유지 | 유지 | 워크스페이스 삭제 시 소멸 |

- 결론: **요청자 식별의 기준은 `sessionKey`** 다. 재시작·탭 재시작 뒤에도 같은 탭을 가리킨다. 입력할 때는 그 순간의 `currentSessionId` 로 풀어야 한다(`resolveMcpGatewayTarget(sessionKey, …)`, `index.ts`:611·683).
- **세션 복구(저장본에서 이어하기)는 새 탭을 만든다**: `createRestoreTabOpener` 가 `addTab(workspaceId, name, cwd)` 를 부르고(`sessionRestoreTabOpener.ts`:19-28) `sessionKey` 를 넘기지 않으므로 새 키가 생긴다. `SessionSnapshotService.ts` 에는 `sessionKey` 문자열이 없다(검색 0건). 즉 복구된 에이전트는 **다른 sessionKey** 로 돌아온다. → "원래 세션이 사라졌다"로 보이고 사용자가 대상 세션을 골라야 한다.
- 대상 후보를 좁히는 데 쓸 사실: 요청 때 `workspaceId`·`cwd`·탭 이름(alias)·agent 종류를 함께 저장해 두면, 제출 화면에서 "같은 워크스페이스·같은 폴더의 에이전트 탭"을 먼저 보여 줄 수 있다. 세션 목록은 `workspaceService.listMcpSessions(undefined, true)`(:292-298)로 얻는다.
- 세션에 묶인 MCP 토큰은 PTY 세션 단위다(`mcpCallerSession.ts`:28-29 "a new terminal under the same key gets a new token"). 새 세션의 에이전트가 `decision.get/list` 를 부를 수 있어야 하므로 **조회 권한을 요청자 sessionKey 에 묶지 않는다**(todo·loop 처럼 서버 전체 공유). 범위를 좁히려면 워크스페이스 단위가 한계다.
- 탭이 닫히면 알 수 있다: `workspaceService.onTabsRemoved(listener)`(:169-178, memory 가 사용). 결정 요청은 이때 지우지 말고 "요청자 없음" 표시만 한다.

## 7. 프런트엔드

### 7.1 마크다운·mermaid 의존성
- `frontend/package.json`: `react-markdown ^9.1.0`(:78), `remark-gfm ^4.0.1`(:82), `mermaid ^11.4.1`(:73), `rehype-highlight`(:81), `highlight.js`(:71).
- 사용처: `react-markdown`·`remark-gfm`·`rehype-highlight` 는 `frontend/src` 에서 **import 0건**(CLAUDE.md 의 "미사용 의존성" 기록과 일치). `mermaid` 는 편집기에서만 동적 import 한다(`editor/core/mermaid-render.ts`:108).
- `mermaid-render.ts` `defaultMermaidRenderer`(:107-134): `securityLevel: 'strict'`(:113), `suppressErrorRendering: true`, 테마 변수, 렌더 후 임시 노드 제거. **그대로 재사용 가능**하다(편집기와 독립된 함수). 주의: `mermaid.initialize` 는 모듈 전역 한 번이고(`moduleLoaded`), 결과 SVG 는 `innerHTML` 로 넣는다(`mermaid-blocks.ts`:136).

### 7.2 기존 마크다운 렌더러의 재사용성
- 편집기는 CodeMirror 6 라이브 미리보기(`editor/vendor/atomic-editor/AtomicCodeMirrorEditor.tsx`)이고 `readOnly` prop 이 있다(:155, :254). 표·mermaid·코드 강조·수식을 이미 그린다.
- 두 가지 길:
  - (A) `react-markdown + remark-gfm` 로 읽기 전용 컴포넌트를 새로 만든다. 장점: 가볍고, 원시 HTML 은 기본적으로 그리지 않는다(react-markdown 은 `rehype-raw` 없이는 HTML 을 문자로 둔다 — 라이브러리의 알려진 기본 동작, 저장소 코드로 확인한 것은 아님). 이미 의존성에 있다. ```mermaid 코드 블록만 `defaultMermaidRenderer` 로 바꿔 그린다.
  - (B) 편집기를 `readOnly` 로 넣는다. 장점: 편집기와 모양이 같다. 단점: 항목마다 편집기 인스턴스가 생겨 무겁고(결정 항목 N개 × 선택지 설명), 커서 줄에서 원문이 드러나는 라이브 미리보기 특성이 읽기용 화면에 어색하다. 추측: 편집기의 원시 HTML 처리 방식은 확인하지 못했다.
  - **(A) 를 권한다.** 편집기 번들(`tsconfig.editor.json` 별도 프로젝트)과도 분리된다.
- 새 컴포넌트 테스트를 실제 렌더로 쓰면 `tsconfig.test.json` 등록과 전용 스크립트 목록을 함께 챙겨야 한다(CLAUDE.md 테스트 규칙).

### 7.3 i18n
- 카탈로그 `frontend/public/locales/messages.{en,ko}.json`, 같은 키를 두 곳에. 키는 `{영역}.{대상}.{용도}`(예: `header.tools.loop`, `loop.title`; en :1620, :1720). 복수형은 `.one/.other`(:1724-1725). 서버 오류는 `apiError.<CODE>`.
- 새 영역 키 제안: `decision.*`, 메뉴는 `header.tools.decisions` 와 `header.tools.decisions.pendingCount.{one,other}`.
- **에이전트가 쓴 본문(마크다운)은 번역 대상이 아니다.** 화면 틀(버튼·머리글·상태)만 카탈로그를 거친다. ko 카탈로그에서 "Workspace" 음차 금지, 자리표시자 뒤 조사 금지 규칙을 지킨다. 가드: `frontend/tests/unit/i18nGuards.test.ts`.

### 7.4 「미결정 목록」을 둘 곳
- **Tools 메뉴**: `Header.tsx` `toolsMenuItems`(:159-182). Loop 항목이 "켜진 수"를 `shortcut` 칸에 보여 주는 선례가 있다(:177-181). 같은 방식으로 「결정 요청 (미결정 n)」을 넣을 수 있다. 단 이 메뉴는 **모바일에서 숨는다**(:309 `!isMobile`).
- **헤더 버튼**: `todoButton` 슬롯(:74, :283)처럼 배지 달린 버튼. 미결정이 있을 때만 보이게 하면 눈에 띈다. 모바일에서도 보인다.
- **탭 표시**: `tab.awaitingInput`(FR-AITUI-024)이 탭·워크스페이스 목록에 "입력 대기" 표시를 이미 그린다. 같은 자리에 "결정 대기"를 얹으면 어느 에이전트가 기다리는지 보인다(추가 범위, 선택).
- 창 열림 상태 관리는 `App.tsx` 의 `showLoopDialog`(:253, :1666-1668)나 `todoPanelStore`(:111) 방식을 따른다.
- UI 변경은 사용자 메모리 지침상 **UX 서브에이전트가 `docs/design/*.html` 시안을 먼저 만든다**(선례 `docs/design/html-viewer.html`).

## 8. 보안·한계

- **마크다운 XSS**: 원시 HTML 을 그리지 않는다(§7.2 A). 링크는 `http/https` 만 허용하고 `javascript:`·`data:` 를 막는다. 이미지 URL 은 외부 요청을 일으키므로(사용자 IP 노출·추적) 막거나 CSP 로 걸러진다: 앱 CSP 가 `img-src 'self' data: blob:`, `script-src 'self'`, `connect-src 'self'` 다(`middleware/securityHeaders.ts`:38-52). 외부 이미지는 CSP 가 이미 차단한다.
- **mermaid**: `securityLevel: 'strict'` 유지(HTML 라벨·클릭 핸들러 비활성). 추측: 매우 큰 다이어그램은 메인 스레드를 오래 잡는다 — 블록 크기 상한(예: 20KB)과 블록 수 상한을 둔다. 렌더 실패는 블록 안에 오류로 표시한다(`suppressErrorRendering`).
- **페이로드 상한**: MCP 본문 1 MiB(`McpNodeHttpBoundary.ts`:5)가 최상한. 기능 수준 상한을 스키마로 건다(선례: todo `title` 200자, `detail` 20000자 — `McpTodoTools.ts`:31-32; memory 본문 2000자). 제안: 항목 ≤ 20, 선택지 ≤ 10/항목, 마크다운 필드 ≤ 20000자, 전체 ≤ 256KB, 사용자 메모 ≤ 2000자.
- **입력 주입**: 사용자 메모와 선택지 라벨이 터미널에 들어간다. bracketed paste 틀 안에 넣고, 본문에서 paste 표식을 제거하며(`pasteFrame.ts`:21-22), 제어 문자를 걸러야 한다(선례: `terminal.input` 이 `[\u0000-\u0008\u000b-\u001f\u007f]` 를 거부, `McpToolService.ts`:1427).
- **프롬프트 주입(에이전트 → 사용자)**: 에이전트가 쓴 문서가 사용자를 속일 수 있다(예: 권장 표시 남용). BuilderGate 가 그리는 틀(요청자 세션 이름·시각·"에이전트가 작성함" 표시)은 본문과 시각적으로 구분한다. 참고: memory 에는 `threatScan.ts` 가 있다(저장 내용 검사). 결정 요청에 같은 검사를 걸지는 결정 필요(Q7).
- **외부 접근(#231)**: MCP 리스너는 기본 loopback, whitelist 모드에서만 외부 허용(SEC-MCP-001; `McpControlService.ts`:74 `bindMode`). 외부 클라이언트는 `mcpCallerSession` 으로 세션에 묶이지 않는다(loopback 전용, :48). 고정 키로 들어온 외부 호출은 `sessionKey` 가 없다 → §1.3 대로 scope 를 주지 않으면 자동으로 막힌다.
- **federation**: 연결된 서버의 요청은 actor type 이 peer 다(`McpPeerTools.ts`:81 `isPeerRelay`). 기본적으로 `LOCAL_ONLY_TOOLS` 에 없는 도구는 `server` 인자를 받아 원격에서 실행될 수 있다(`McpFederation.ts`:30-46, `takesServerArgument`). 결정 요청은 **요청자 세션이 이 서버에 있어야** 하고 화면도 이 서버의 사용자에게 뜨므로 `LOCAL_ONLY_TOOLS` 에 넣는다(memory·room·whoami 와 같은 취급, :30-42).
- **주소의 인증**: 결정 페이지는 앱 본체이므로 기존 로그인(JWT)이 그대로 지킨다. html-view 처럼 토큰이 든 무인증 URL 을 만들지 않는다. 주소의 id 는 추측 가능해도 된다(인증 뒤에 있다).
- **조용한 실패**: 브라우저가 하나도 연결돼 있지 않으면 `broadcastAll` 은 아무에게도 닿지 않는다. 도구 응답에 "지금 열린 화면 수"를 싣거나, 최소한 미결정 목록과 배지로 나중에 보이게 한다.

## 9. 관련 SRS

- 색인: `docs/spec/00.index.md`. 현재 Active Target 은 `mobile-ux`(이 기능과 무관) → **새 target 등록이 필요**하다(예: `decision-request`, objective). 에픽 작업 중에는 `--target` 을 항상 명시한다.
- scope 후보:
  1. **새 scope(권장)**: 다음 번호 `55.decision-request.srs.md`, 접두 예 `DEC`(현재 최고 번호가 54 agent-memory). `speckiwi scaffold-scope` 로 만든다. 선례: todo-panel(52, TODO), loop-scheduler(48, LOOP), agent-memory(54, MEM)는 "서비스 + 창 + MCP 도구"를 한 scope 에 담았다. 이 기능도 같은 모양이다.
  2. `40.mcp-session-orchestration`(MCP) 에 도구 요구만 추가: 최신 번호는 FR-MCP-031 이므로 다음은 FR-MCP-032. 도구가 기존 MCP 요구(scope, federation)를 건드리는 부분은 여기에 승계·추가가 필요할 수 있다.
- 닿는 기존 요구사항:
  | ID | 내용 | 관계 |
  |---|---|---|
  | FR-MCP-012 / FR-MCP-013 | MCP 로 편집기에 파일·HTML 열기 | 통지 방식의 선례 |
  | FR-MDE-028 / SEC-MDE-002 | HTML 뷰어, 격리된 출처 | 쓰지 않는 이유의 근거(§2.2) |
  | FR-MCP-002 | 공용 입력 gateway, submit 의 Enter 분리(AC-7/8) | 입력 경로 |
  | FR-MSG-004 | 방 메시지를 bracketed paste 로 붙여넣기, 재시도 | 입력·보류의 선례 |
  | FR-CMP-003 | composer 가 bracketed paste + Enter | 입력 선례 |
  | FR-AITUI-024 | 선택 입력 대기 표시 | 보류 판정, 탭 표시 |
  | FR-MCP-026 | 터미널에서 띄운 에이전트의 세션 자동 연결 | 요청자 식별 |
  | SEC-MCP-004 / SEC-MEM-002 | scope 구분(세션 vs 고정 키) | scope 설계 |
  | FR-MCP-022 | 연결 서버 통합, server 인자 | LOCAL_ONLY 지정 |
  | SEC-MCP-001 | 리스너 보안, 외부 whitelist(#231) | 외부 호출 취급 |
  | FR-TODO-005 / FR-LOOP-007 | MCP 도구 + 창이 같은 서비스 | 구조 선례 |
  | CON-MEM-001 | node:sqlite 한 파일, 못 열면 기능만 끔 | 저장 선례 |
  | FR-UIDS-028 / FR-UIDS-032 / FR-MDE-036 | 창 pop-out | 창 틀 |
  | FR-I18N-*, NFR-I18N-* | i18n | 화면 문구 |
  | IR-FOP-002 | 파일 작업의 "결정 요청"(충돌 시 선택)을 WS 로 보냄 | **용어 충돌 주의**: 이미 "결정 요청"·`decisionId` 가 파일 조작 충돌 모달에 쓰인다. 이름이 겹치지 않게 범위를 밝힌다 |
- `speckiwi search` 는 "decision request"로 IR-FOP-002 만 찾았다. 같은 기능의 기존 요구는 없다.
- 이슈 절차: 새 기능이므로 GitHub 이슈를 먼저 등록하고(`기능로드맵`), `gh issue list --state all --search` 로 중복을 본다(이번 조사에서는 실행하지 않았다).

## 10. 구현 위험과 미해결 질문

### 위험
- **R1 복구된 세션의 키 변경**: 세션 복구는 새 탭·새 sessionKey 를 만든다(§6). 서버 재시작 뒤 "자동 복구"가 켜져 있으면 미결정 요청의 요청자가 통째로 "사라진 세션"이 된다. 대상 세션 선택 화면이 예외 경로가 아니라 **자주 타는 경로**가 된다.
- **R2 "입력 대기" 판정의 불완전성**: composer 대기를 직접 말하는 신호가 없다(§4.2). 화면 판독은 Claude Code/Codex 의 UI 변경에 깨진다(`agentChoicePrompt.ts` 가 정규식 기반). 잘못 판정하면 선택 메뉴에 결과가 먹히거나 영원히 보류된다. → 보류에 시간 제한과 "지금 넣기" 수동 버튼을 둔다.
- **R3 붙여넣기 뒤 composer 상태**: composer 에 사용자가 쓰던 글이 있으면 결과가 그 뒤에 이어 붙는다. 서버는 composer 내용을 알 수 없다(추측: 화면 판독으로 비었는지 대략 볼 수는 있다).
- **R4 주소와 포트**: MCP origin ≠ 웹 origin(§2.5). 프록시·원격·WSL↔Windows(CLAUDE.md: WSL 의 localhost 는 Windows 리스너에 닿지 않는다)에서 절대 주소가 틀릴 수 있다.
- **R5 딥링크가 없다**: URL 로 화면 상태를 여는 첫 기능이 된다. 로그인 전 접근·새로고침·여러 탭에서의 동작을 정해야 한다.
- **R6 문서 경로의 표기**: 서버(Windows)와 에이전트(WSL)의 경로 표기가 다를 수 있다. 결과 텍스트의 "경로"는 실패할 수 있으므로 **MCP 조회 도구를 1순위**로 적는다. 또한 데이터 디렉터리는 에이전트의 작업 폴더 밖이라 권한 프롬프트가 뜰 수 있다(추측).
- **R7 봉인된 소스**: 통지를 위해 `WsRouter.ts` 를 고치면 authority 재발행 절차가 걸린다(CLAUDE.md "봉인된 소스" — 핀 소스 6개에 `WsRouter.ts` 포함). `broadcastAll` 을 **부르기만** 하면 고칠 필요가 없다. `SessionManager.ts` 를 건드리는 변경(대기 신호 리스너 추가 등)은 `TerminalResourcePolicy.test.ts` 같은 저장소 전체 가드에 걸릴 수 있다.
- **R8 여러 브라우저**: `broadcastAll` 은 모든 연결에 간다. 같은 요청 창이 PC·휴대폰에 동시에 뜨고, 한쪽이 결정하면 다른 쪽을 닫거나 "이미 결정됨"으로 바꿔야 한다. 동시 제출은 DB 에서 `status='pending'` 조건 갱신으로 한 번만 성공하게 한다.
- **R9 창 폭주**: 에이전트가 요청을 연달아 올리면 창이 계속 뜬다. 자동으로 여는 것은 "화면에 결정 창이 없을 때 한 번"으로 제한하고 나머지는 배지로 알린다(설계 판단). "내용에 문제가 없으면 띄운다"의 "문제"가 무엇인지 정의가 필요하다(Q5).
- **R10 중복 요청**: 컴팩션 뒤 에이전트가 같은 질문을 다시 올릴 수 있다. 본문 해시로 같은 요청자의 미결정 중복을 알려 준다(memory 의 `content_hash` 유니크 색인 선례, `memoryDatabase.ts`:36).
- **R11 테스트 표면**: 새 `*.test.ts` 는 모놀리식 러너가 찾지 않는다. 파일별 `npx tsx --test` 로 돌려야 한다. 정책 자원을 읽으면 `TerminalResourcePolicy.test.ts` 를 돌린다.

### 미해결 질문
- **Q1** "전송이 아니라 입력"은 Enter 를 누르지 않는다는 뜻이 맞는가? 맞다면 사용자가 터미널로 가서 Enter 를 눌러야 한다. 「결정하고 바로 보내기」 선택지를 둘 것인가?
- **Q2** 보류의 범위: Enter 를 누르지 않는다면 에이전트가 작업 중이어도 넣어도 되는가(Claude Code 는 받는다), 아니면 반드시 대기 상태에서만 넣는가?
- **Q3** 세션에 묶이지 않은 호출자(고정 키·외부)가 올린 요청을 받는가? 받는다면 결과는 어디에 입력하는가?
- **Q4** 원래 세션이 살아 있어도 사용자가 다른 세션으로 보낼 수 있게 하는가?
- **Q5** "내용에 문제가 없으면 띄운다"의 검사 항목(스키마 검증만인가, 위협 검사도인가)과 문제가 있을 때 도구가 돌려줄 오류.
- **Q6** 조회 범위: 모든 세션이 모든 결정 요청을 보는가(todo 식), 워크스페이스 단위인가?
- **Q7** 보존 기간: 결정이 끝난 요청과 문서를 언제 지우는가(건수 상한·기간·수동)?
- **Q8** 결정 뒤 수정: 제출한 결정을 바꿀 수 있는가(다시 입력되는가)?
- **Q9** 문서 파일을 디스크에 둘 것인가(§5.4), DB 본문 + MCP 조회만으로 충분한가?
- **Q10** multiple 형식의 최소·최대 선택 수, "하지 않는다" 같은 배타 선택지를 형식으로 표현할 것인가?
- **Q11** 모바일: Tools 메뉴가 숨으므로 진입점을 어디에 둘 것인가? pop-out 은 터치 기기에 없다.

## 11. 「더 자세히 설명해 주세요」 — 항목별 추가 설명 요청 (추가 요구)

요구: 각 결정 항목 아래에 버튼과 질문 입력창을 둔다. 누르면 요청을 올린 에이전트에게 그 항목을 더 설명해 달라는 요청이 간다.

### 11.1 흐름
1. 사용자가 항목 N 아래에 궁금한 점을 적고(비워도 된다) 버튼을 누른다.
2. 프런트 → `POST /api/decisions/:id/items/:n/explanations { question }`(JWT). 서버는 `decision_explanations` 에 `state='asked'` 행을 만들고 `decisions:changed` 를 broadcast 한다.
3. 서버가 요청 텍스트를 에이전트 터미널에 입력한다(§11.2).
4. 에이전트가 `buildergate.decision.explain` 으로 답한다(§11.3). 서버는 행을 `state='answered'` 로 바꾸고 broadcast 한다.
5. 페이지가 그 항목 아래에 답을 그린다(§11.4).

### 11.2 터미널에 입력되는 텍스트
- 경로는 §3.3 과 같다(bracketed paste, 결정 전용 source). 다만 여기서는 **Enter 까지 보내야 한다.** 사용자는 결정 창에 머물러 있고, 답을 받으려면 에이전트가 이 텍스트를 프롬프트로 받아야 하기 때문이다. 결정 결과("입력만")와 동작이 다르므로 요구사항에 따로 적는다. → Q12
- 컴팩션을 견디도록 자급 형태로 쓴다(제안):

```
[BuilderGate 설명 요청 · 결정 D-42 "배포 방식 결정" · 항목 2 "적용할 AC" · 질문 E-7]
사용자 질문: AC-5 를 빼면 어떤 테스트가 빠지나요?
이 항목을 더 자세히 설명해 주세요. 답은 터미널이 아니라 MCP 도구로 보냅니다:
buildergate.decision.explain {"id":"D-42","item":2,"explanationId":"E-7","markdown":"..."}
원본: buildergate.decision.get {"id":"D-42"}. 결정은 아직 내려지지 않았습니다. 다른 작업을 진행하지 말고 설명만 보내 주세요.
```
- 마지막 문장이 중요하다. 에이전트가 이 입력을 "결정이 났다"로 읽고 작업을 재개하면 안 된다.
- 사용자 질문은 한도(예: 1000자)와 제어 문자 제거를 건다(§8).
- 보류: 에이전트가 선택 메뉴를 띄운 상태(`awaitingInput`)면 넣지 않는다. 결정 요청을 올린 에이전트는 보통 답을 기다리며 composer 대기 상태이므로(추측: 에이전트가 요청 뒤 턴을 끝낸 경우) 대부분 바로 들어간다. 전달 실패·보류는 항목 아래에 사유와 함께 보인다.
- 원래 세션이 사라졌으면 설명 요청은 보낼 곳이 없다. 버튼을 끄고 사유를 보이거나, 결정 제출 때처럼 대상 세션을 고르게 한다(다른 세션의 에이전트는 맥락이 없으므로 `decision.get` 으로 읽고 답해야 한다). → Q13

### 11.3 에이전트가 답하는 MCP 도구
- `buildergate.decision.explain`
  - 인자: `id`(결정 id), `item`(항목 번호), `explanationId`(선택 — 어떤 질문에 대한 답인지; 없으면 그 항목의 가장 오래된 미답 질문에 붙인다), `markdown`(≤ 20000자, 표·mermaid 허용, 렌더 규칙은 본문과 같다).
  - 응답: `{ ok, explanationId, state }`. 이미 결정·취소된 요청이면 `DECISION_CLOSED` 같은 코드로 알려 에이전트가 헛일을 멈추게 한다.
  - scope: `mcp:decisions.write`. 호출자 제한: 요청자 sessionKey 와 같은 세션만 답하게 할지, 아무 세션이나 답하게 할지 정해야 한다. 복구된 세션은 키가 다르므로(§6) **요청자 일치를 강제하면 복구 뒤에 답할 수 없다.** 강제하지 않고 답한 세션을 기록하는 쪽을 권한다.
- 질문 없이 에이전트가 스스로 설명을 덧붙이는 것도 같은 도구로 허용할 수 있다(`explanationId` 없음 + 미답 질문 없음 → 새 행, 질문 칸 빈 채). 범위를 넓히는 일이므로 결정 필요. → Q14
- 원본 문서(요청 JSON)는 **고치지 않는다.** 설명은 별도 행으로 쌓는다. 그래야 "무엇을 보고 결정했는가"의 기록이 남고, `decision.get` 이 원본과 질문·답변 기록을 함께 돌려줄 수 있다.

### 11.4 페이지가 받아 보여 주는 방식
- 실시간 갱신: `decisions:changed { id }` broadcast → 프런트가 `GET /api/decisions/:id` 를 다시 읽는다(§2.3 의 todo 방식, debounce). 별도 스트리밍은 필요 없다. WS 재연결 때도 한 번 다시 읽는다(`useTodos` 가 그렇게 한다).
- **다시 읽을 때 사용자가 고르던 값이 지워지면 안 된다.** 선택·메모 입력은 프런트 로컬 상태(또는 서버 임시 저장)로 두고, 서버에서 온 데이터는 설명 기록과 상태만 갱신한다. 이것이 이 화면에서 가장 놓치기 쉬운 결함이다.
- 대기 표시: 항목 아래 질문 행에 상태를 보인다 — `전달 대기`(에이전트가 바빠 아직 입력 못 함) → `답변 기다리는 중`(입력됨) → 답 표시. 전달 실패는 사유와 「다시 보내기」.
- 시간 초과: 에이전트가 답하지 않을 수 있다(무시, 컴팩션, 세션 종료). 일정 시간 뒤 "아직 답이 없습니다"와 「다시 요청」을 보인다. 자동 재전송은 하지 않는다(같은 프롬프트가 중복 입력된다).
- 기록: 항목 아래에 질문·답 쌍을 시간순으로 쌓는다. 답은 본문과 같은 마크다운 렌더러로 그린다. 한 항목에 미답 질문이 있는 동안 버튼을 끌지(직렬), 여러 개를 허용할지 정한다 — 에이전트 입력창에 요청이 겹쳐 쌓이는 것을 막으려면 **요청 단위로 한 번에 하나**가 안전하다(제안).
- 창이 닫혀 있을 때 답이 오면: 배지·목록에 "새 설명" 표시. 창을 자동으로 다시 띄울지는 R9 와 같은 판단.

### 11.5 결정 제출과의 관계
- **설명을 기다리는 동안에도 결정할 수 있어야 한다.** 에이전트가 답하지 않을 수 있으므로, 막으면 화면이 잠긴다. 미답 질문이 있을 때 제출하면 확인 한 번을 받는다(제안).
- 제출 시 미답 질문은 `state='superseded'`(결정으로 대체됨)로 닫는다. 그 뒤 도착한 `decision.explain` 은 `DECISION_CLOSED` 로 거절하거나 기록만 한다.
- 입력 순서 문제: 설명 요청이 아직 "전달 대기"인데 결정이 제출되면, 대기 중인 설명 요청은 **버리고** 결정 결과만 입력한다. 에이전트가 설명을 쓰는 도중(요청은 이미 입력됨)에 결정이 제출되면 결과 텍스트는 에이전트 작업 중에 composer 로 들어간다 — Q2 의 답에 따른다.
- 결정 결과 텍스트에 질문·답변 기록을 싣지 않는다(길어진다). "질문 n건 있었음"과 `decision.get` 안내만 적는다. 단, 사용자가 항목에 적은 **별도 요청 메모**는 싣는다(원 요구).
- 취소(`decision.cancel`)도 미답 질문을 닫는다.

### 11.6 DB 기록
`decision_explanations`:
| 열 | 뜻 |
|---|---|
| `id` | 질문 id(E-n) |
| `request_id`, `item_no` | 어느 결정의 어느 항목 |
| `question` | 사용자 질문(빈 문자열 허용) |
| `asked_at` | 질문 시각 |
| `delivery_state` | `waiting` · `delivered` · `failed` (+ 실패 코드) |
| `delivered_at`, `delivered_session_key` | 실제로 입력된 시각과 세션 |
| `answer_md` | 에이전트의 설명(마크다운) |
| `answered_at`, `answered_by_session_key`, `answered_by_alias` | 답한 시각과 세션 |
| `state` | `asked` · `answered` · `superseded` · `cancelled` |
- 감사 로그에는 id 와 상태만 남긴다(본문 제외, §1.2).
- `decision.get` 응답에 항목별 `explanations[]` 를 넣어, 새 세션의 에이전트가 이미 무슨 설명을 했는지 볼 수 있게 한다.

### 11.7 이 추가 요구가 만드는 질문
- **Q12** 설명 요청은 Enter 까지 자동으로 보내는가? (보내지 않으면 사용자가 터미널에 가서 Enter 를 눌러야 하고, 기능의 뜻이 반감된다. 보낸다면 결정 결과의 "입력만"과 다른 동작임을 요구사항에 밝힌다. 서버 내부 호출이므로 scope 문제는 없다.)
- **Q13** 원래 세션이 사라졌을 때 설명 요청을 다른 세션에 보낼 수 있게 하는가, 버튼을 끄는가?
- **Q14** 질문 없이 에이전트가 먼저 설명을 덧붙이는 것을 허용하는가?
- **Q15** 한 번에 미답 질문 하나만 허용하는가(요청 단위), 항목마다 하나인가, 제한 없는가?
- **Q16** 답변을 기다리는 시간 초과 값과, 초과 뒤의 처리(재요청만인가 자동 종료인가).
