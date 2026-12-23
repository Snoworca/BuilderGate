# BuilderGate

코딩 에이전트 병렬 운용을 위한 웹 기반 통합 개발 환경. 상세 비전은 [PRD.md](./PRD.md) 참조. 프로젝트 구조는 [구조 문서](./docs/struct/2026-04-02/00.index.md) 참조 — 단 그 문서의 포트 표기(4242/4545)는 구식이며 아래 Rules 의 2222 가 우선한다.

## 목적

브라우저 하나로 다수의 셸 세션을 관리하고, 세션 간 에이전트 명령을 중계한다. 파일 편집은 마크다운 편집기로 도달 가능하며, 파일 탐색(Mdir)은 아직 UI 로 도달할 수 없다(아래 참조). 최종 목표는 원격에서 N개 코딩 에이전트를 동시 운용하여 병렬 개발을 수행하는 것.

**앞으로의 목표: 지하철에서도 길거리에서도 일을 할 수 있게 만든다** (2026-12-24, 사용자 지시). 휴대폰만으로 에이전트에게 일을 시키고, 질문하고, 보고받을 수 있어야 한다. 새 기능을 설계할 때는 작은 화면, 한 손 조작, 자주 끊기는 연결에서도 쓸 수 있는지 먼저 확인한다.

- 웹 터미널 (다중 세션/탭, PTY 기반) — 현재 렌더 트리에 연결된 주 기능
- MCP 통합 — 가동 중 (`McpControlDialog`, `McpControlService`)
- 세션 간 에이전트 오케스트레이션 — 가동 중 (`AgentLifecycleService`, agent profile, webhook)
- Mdir 스타일 파일 매니저 — 코드는 있으나 `App.tsx` 에 연결되어 있지 않음 (Project Structure 하단 주석 참조)
- 마크다운 편집기 — 가동 중 (`components/editor/`, CodeMirror 6 기반 `src/editor/` 벤더링). 모달리스 창으로 뜨며 세션 경로 우클릭에서 `CLAUDE.md`·`CLAUDE.local.md`·`AGENTS.md` 를 연다. 코드/데이터 파일은 코드 모드(문법 강조·줄바꿈 토글)로, 이미지·SVG 는 읽기 전용 뷰어로 열리며, 줄바꿈 방식과 BOM 은 저장 시 보존되고 비 UTF-8 파일은 읽기 전용이다. 요구사항은 `docs/spec/41.markdown-editor.srs.md`
- 구 마크다운/코드 뷰어 — 커밋 `b37728a` 에서 제거됨. 잔존 배선 있음 (`hooks/useFileContent.ts`, `utils/viewableExtensions.ts`, `MdirPanel` 의 `onOpenViewer`) + 미사용 의존성 `react-markdown`/`mermaid`/`highlight.js`/`rehype-highlight`/`remark-gfm`
- Task 관리자 — 예정

## Quick Start

```bash
start.bat --port 2222
```

**검증 접속 포트는 항상 2222이다.** 아래 Rules와 현재 AGENTS의 소유권 사전검토를 따른다.
브라우저에서 `https://localhost:2222` 접속. 서버 상태 확인: `curl -k https://localhost:2222/health`
- 비밀번호는 **`BUILDERGATE_PASSWORD` 환경변수**로 넘긴다. 코드에 기본값이 없다(#57) — `frontend/tests/e2e/testPassword.ts` 의 `requireTestPassword()` 가 미설정 시 그 사실을 이름과 함께 던진다. `config.json5` 의 저장값은 암호화되어 있어 그 파일로는 확인할 수 없다. **값을 이 문서나 어떤 추적 파일에도 적지 않는다** — 조직 규정이 로컬 테스트 값에 예외를 두지 않고 이 저장소는 public 이다
- 코드 수정하면 자동으로 갱신됨

## Tech Stack

- **Backend**: Node.js + Express + TypeScript, node-pty, JWT auth
- **Frontend**: React 19 + TypeScript, Vite 7, xterm.js 6
- **Communication**: WebSocket (`/ws`, 양방향) — 터미널 입력·출력·resize 모두 WS 로 전송
- **Config**: `server/config.json5` (JSON5 + Zod validation)

## Project Structure

```
server/src/
  services/SessionManager.ts   # PTY 세션 관리 + 출력 브로드캐스트
  services/FileService.ts      # 파일 탐색/CRUD
  services/AuthService.ts      # JWT 인증
  ws/WsRouter.ts               # WebSocket 라우팅 (터미널 입력/출력/resize)
  routes/sessionRoutes.ts      # REST API (세션 생성/삭제)
  routes/fileRoutes.ts         # 파일 API

frontend/src/
  components/Terminal/          # xterm.js 래퍼
  components/dialog/            # WindowDialog + modal/modeless 두 밴드 스택
  components/editor/            # 편집기 창 (배치·가시성·저장·닫기 판정)
  editor/                       # CodeMirror 6 벤더링 (atomic-editor, MIT)
  contexts/WebSocketContext.tsx # WS 연결/재연결 상태
  hooks/useWorkspaceManager.ts  # 워크스페이스·탭 상태
  hooks/useEditorWindows.ts     # 편집기 창 목록·복원·저장

# 아래는 현재 App.tsx 렌더 트리에 연결되어 있지 않다
# (사장 코드, 2026-08-14 import 그래프 전수 — main.tsx 기점 도달 127 / 전체 152)
#   frontend/src/hooks/       useSession.ts, useTabManager.ts, useKeyboardNav.ts,
#                             useCwd.ts, useFileContent.ts, useLayoutMode.ts, useFileBrowser.ts
#   frontend/src/components/  FileManager/, Sidebar/, StatusBar/,
#                             Modal/ShellSelectModal.tsx, MetadataBar/index.ts
#   frontend/src/utils/       viewableExtensions.ts, splitWebSocketLifecycle.ts
#   Grid/EmptyCell.tsx — Grid/index.ts 배럴이 재수출하나 렌더 사이트가 없어
#                        프로덕션 번들에서 tree-shake 됨
```

## Rules

- 현재 사용자 지시와 `AGENTS.md`의 프로젝트 목표·SRS·strict TDD·독립 리뷰·provenance·보존 규칙을 따른다. 진행 상태는 GitHub 이슈와 라벨(`진행중`·`구현완료`)로 확인한다. `docs/plan/2026-09-08.remaining-work-autonomous.plan.md` 는 2026-09 시점의 기록으로만 남는다(#43). editor branch의 과거 실행 기록은 통합 상태의 검증 증거가 아니다.
- 실제 검증은 `start.bat --port 2222`와 `https://localhost:2222`를 사용한다. 임의 포트 병렬 레인 예외는 없다. TCP2001/2002 서버는 종료하거나 테스트에 사용하지 않는다.
- **TCP2002 는 이 프로젝트가 이 시스템에 실제로 배포되어 운영 중인 포트다. 2002 포트를 점유한 프로세스를 어떠한 경우에도 종료하지 않는다.** `stop.bat`·`stop.js`·내부 shutdown 엔드포인트·OS 수준 종료 모두 금지이며, 2002 를 멈춰야 검증이 진행되는 상황이라면 멈추지 말고 그 사실을 사용자에게 보고하고 지시를 기다린다. 2001 도 같은 프로세스가 함께 점유하므로(2026-09-10 실측: 하나의 PID 가 2001·2002 를 동시에 LISTENING) 2001 을 내리는 것이 곧 운영 중단이다 — 위 줄의 2001/2002 종료 금지는 그대로 유효하다. `tools/start-runtime.js` 는 다른 데몬이 떠 있으면 "A different BuilderGate daemon is already running" 을 내며 2222 로 뜨지 않는데, 그때 2002 를 내리는 것은 해결책이 아니다. 데몬을 거치지 않고 이 체크아웃의 `server/dist/index.js` 를 `NODE_ENV=production PORT=2222` 로 직접 띄우면 데몬 상태 파일을 건드리지 않고 검증할 수 있다. 그때 상속된 `BUILDERGATE_*` 는 설치본을 가리키므로 자식 환경에서 전부 제거하되 `NODE_ENV` 는 남긴다.
- 종료는 `stop.bat`를 우선하되 **범위를 명시한다**: `stop.bat --port 2222`. 포트를 대지 않으면 상속된 `BUILDERGATE_ROOT` 가 대상을 고르며, 그것이 설치본을 가리키면 운영 데몬(2001/2002)이 멈춘다(#50). 이 체크아웃 밖의 root 가 상속된 경우 `stop` 은 이제 거부하며, 정말 그 대상이면 `--root <dir>` 또는 `--allow-foreign-root` 로 말해야 한다. 정상 종료가 불가능한 TCP2222의 BuilderGate listener만 OS의 실제 owning PID, 실행 파일과 명령줄이 이 checkout 소유인지 검증한 후 그 PID 하나를 종료할 수 있다. 전체 Node 종료, process tree 종료, wrapper 취소/신호, 다른 node.exe 종료는 금지다. 포트가 이미 비었으면 잔여 프로세스를 종료하지 않는다.
- 환경 변수는 실행별로 확인하고 보호 guard/소유 경로 설정을 보존한다. 상속된 설정이 설치본을 가리키는지 확인하고, 필요한 변경은 검토된 child environment에만 적용한다. `BUILDERGATE_*` 일괄 삭제나 parent 환경 변경을 기본 절차로 사용하지 않는다. 실제 설정의 load/merge와 경로를 확인하며 비밀값을 출력하지 않는다.
- 원본 dirty/untracked/config 파일을 다른 worktree에 복사해 baseline을 만들지 않는다. 깨끗한 전용 checkout에서 검토된 소유 fixture를 만들고 정확한 입력 hash와 HEAD를 기록한다.
- 스크린샷은 `.playwright-mcp/`에 저장한다. UI는 요구된 editor 통합 외에 개인 판단으로 바꾸지 않는다. 연구·계획과 검증의 역할 분리 및 모델 선택은 현재 사용자/AGENTS 지시를 따른다.
## 🚨 TCP 2002 는 지금 운영 중이다. 이 프로세스를 종료시키지 마라 (2026-09-21, 사용자 지시)

**2002 는 이 시스템에 실제로 배포되어 서비스 중인 포트다. 어떤 이유로도, 어떤 우회로도
그 프로세스를 죽이지 않는다.** 위 Rules 의 금지 조항은 그대로 유효하며, 이 절은 그것을
**기계적으로 식별 가능하게** 만든다 — 규칙을 아는 것과 눈앞의 PID 가 그것인지 아는 것은
다른 일이고, 사고는 항상 후자에서 난다.

### 식별자: PID 가 아니라 명령줄로 가른다

PID 는 재부팅마다 바뀌므로 외워 둘 수 없다. **명령줄이 판별자다.**

| | 운영 데몬 — **절대 금지** | 이 체크아웃 — 소유 확인 후 그 PID 하나만 |
|---|---|---|
| 명령줄 | `C:\Work\agent-tools\builder-gate__\node\node.exe C:\Work\agent-tools\builder-gate__\server\dist\index.js` | `node dist/index.js` (상대 경로) |
| 실행 파일 | 설치본 안의 `node.exe` | 시스템 node / nvm node |
| 포트 | **2001 과 2002 를 한 PID 가 동시에** | 2222 |
| cwd | `C:\Work\agent-tools\builder-gate__\server` | `.../ProjectMaster*/server` |

즉 **절대 경로면 설치본, 상대 경로면 내 것**이다. 2026-09-21 실측 당시 데몬은 PID 30596
이었고 2001·2002 를 함께 LISTENING 했다. **2001 을 내리는 것이 곧 2002 운영 중단이다.**

종료 전에 반드시:

```bash
# WSL 에서도 Windows 리스너를 본다 (ss 로는 안 보인다)
cmd.exe /c "netstat -ano" | tr -d '\r' | grep LISTENING | grep -E ":(2001|2002|2222)\s"
# 대상 PID 의 명령줄을 눈으로 확인한다 — 절대 경로면 중단
```

그리고 작업 **뒤에도** 같은 명령으로 2001·2002 가 같은 PID 로 남아 있는지 본다.

### 오늘 실제로 아슬아슬했던 세 가지

1. **`pkill -f "<패턴>"` 은 자기 자신을 매치한다.** 2026-09-21 실측: `pkill -f "playwright test tests/e2e/issue113"` 가 그 문자열을 담은 **자기 셸**을 죽여 exit 144 로 끝났고 편집이 유실됐다. 패턴이 넓었다면 데몬을 잡았을 수 있다. → 종료는 `pgrep` 으로 **후보를 먼저 출력**하고, 각 PID 의 `/proc/<pid>/cmdline` 또는 `Win32_Process.CommandLine` 을 확인한 뒤 **PID 하나씩** 지목한다.
2. **`taskkill /T` 는 트리를 지운다.** 부모를 잘못 고르면 자식까지 간다. 대상이 확정된 리프 프로세스면 `/T` 를 쓰지 않는다.
3. **cmd.exe 는 설치본의 `BUILDERGATE_SHUTDOWN_TOKEN` 과 `BUILDERGATE_DAEMON_STATE_PATH` 를 상속한다.** 그 상태에서 내부 shutdown 엔드포인트나 `stop` 을 부르면 **대상은 2002 다.** WSL 셸에는 그 변수가 하나도 없어서 WSL 기준 경험이 그대로 옮겨지지 않는다(아래 cmd.exe 절 참조).

### 2002 를 멈춰야만 진행되는 상황이면

멈추지 말고 **그 사실을 보고하고 지시를 기다린다.** 우회로를 찾지 않는다. 검증이 필요하면
데몬을 거치지 않고 이 체크아웃의 `server/dist/index.js` 를 `NODE_ENV=production PORT=2222`
로 직접 띄운다 — 데몬 상태 파일을 건드리지 않는다.

## 테스트 규칙 (필수)

아래 날짜별 수치와 실패 서술은 병합 전 관찰 기록이다. 현재 통합 결과로 재라벨링하지 않는다. 현재 admission은 exact20 자식과 no-kill observer 계약이며 canonical bbf59ed에서3회 통과했다; 통합 source에는 새 검증이 필요하다. split은15 ordinary PASS/13 TODO의 기록이며 완료가 아니다. 표의 명령은 실행 surface 안내이지 안전성 검토 면제가 아니다.

**모든 버그 픽스는 반드시 테스트를 작성해야 한다. 테스트 없이 버그 픽스를 완료로 간주하지 않는다.**

### 백엔드 단위/통합 테스트

**테스트 표면이 여러 곳으로 흩어져 있다. 회귀를 보려면 아래를 전부 돌려야 한다.**

| 스위트 | 위치 | 실행 |
|---|---|---|
| 모놀리식 러너 | `server/src/test-runner.ts` (자기완결형, `*.test.ts` 를 디스커버리하지 않음) | **cwd=`server/`** 에서 `npx tsx src/test-runner.ts` |
| node:test (server) | `server/src/**/*.test.ts` (개수는 `find server/src -name '*.test.ts' \| wc -l`) | **cwd=`server/`** 에서 `npx tsx --test src/<경로>.test.ts` — 파일별 |
| daemon | `tools/daemon/*.test.js` (19개) | 루트 `npm run test:daemon` (server 빌드 선행) |
| wave3 closure | `tools/wave3/fair-readmission-closure-v3*.test.mjs` (21개, node:test — 그중 게이트는 `admission-gate` 1개) | `node --test tools/wave3/<파일>` — npm 스크립트 없음. **그 게이트는 형제 20개를 재실행하니 아래 주의 참조** |
| wave3 증거 스크립트 | `tools/wave3/{authority-promotion-evidence, canary-admission-evidence, fair-scheduler-decision, retained-shadow-parity, terminal-resource-consumer-manifest}.test.mjs` (5개, **node:test 아님**) | `node tools/wave3/<파일>` (일부는 `--regenerate-green` 등 플래그를 받음) |
| wave1 | `tools/wave1/g1-decision-gate.test.mjs` (1개) | `node --test tools/wave1/g1-decision-gate.test.mjs` — 스크립트 없음 |
| server tools | `server/tools/*.test.{cjs,mjs}` (3개, node:test) | `node --test server/tools/<파일>` — 스크립트 없음 |
| 릴리즈 파이프라인 가드 | `tools/build-portable-runtime-evidence.test.mjs`, `server/tools/canonical-authority-line-endings.test.mjs`, `server/src/benchmarks/FairSchedulerAuthorityGenerationPin.test.ts`, `server/src/utils/retiredSettingsResidue.test.ts` (15 케이스), `tools/wave3/terminal-resource-consumer-manifest.test.mjs` | 루트 `npm run test:release-pipeline` — 다섯을 한 번에 돈다. **릴리즈 빌드를 세 번 깨뜨린 것들을 지키는 가드이므로 릴리즈 전에 반드시 돌릴 것.** 소비자 매니페스트는 2026-09-21 에 체인에 들어왔다(그 전에는 어떤 스크립트도 그것을 부르지 않아 봉인이 조용히 낡았다 — 아래 절 참조) |

주의할 것:

- **저장소 전체를 감시하는 테스트가 있다. 자기 모듈이 아니라 *남의 파일* 때문에 빨개진다.** `server/src/services/TerminalResourcePolicy.test.ts` 는 `server/src` 와 `frontend/src` 전체를 AST 로 훑어 정책 자원에 접근하면서 인벤토리에 등재되지 않은 지점(`unregisteredCallSites`)을 찾는다. **프런트엔드 파일 한 줄을 고쳐서 이 서버 테스트를 빨갛게 만들 수 있다** — 그리고 그것이 이 파일의 목적이다.

  그래서 "내가 건드린 파일의 테스트만 돌린다" 는 전략에 구조적으로 걸리지 않는다. 모놀리식 러너(`src/test-runner.ts`)는 `*.test.ts` 를 디스커버리하지 않으므로 **542/542 를 보고해도 이 파일은 한 번도 돌지 않았다.** 2026-09-19 실측: `acac5a68` 이 `TerminalView.tsx` 의 `getInputQueueLimits()` 에 `limits.inputQueueTtlMs` 읽기를 추가하면서 이 가드가 빨개졌고, **그 상태로 커밋·리뷰·푸시됐다.** 작성자도 리뷰어도 프런트 스위트·모놀리식 러너·release pipeline·타입체크·빌드를 전부 돌렸고, **그중 어느 것도 이 파일을 실행하지 않았다.** 가드는 첫 실행에서 정확히 지목했다 — 아무도 실행하지 않았을 뿐이다.

  **정책 자원(`resourceLimits.*`)을 읽는 코드를 추가·수정했다면 이 파일을 직접 돌린다**: cwd=`server/` 에서 `npx tsx --test src/services/TerminalResourcePolicy.test.ts`.

- **exit code 를 회귀 신호로 믿을 수 없는 파일이 있다.** `server/src/ws/WsRouterSplitHandshake.test.ts` 는 `fail 0` 으로 **exit 0** 을 반환하지만, 그 todo 들은 실제로 assertion 이 깨진 채 `✖ failing tests:` 에 찍힌다(`3 !== 1` 등, 전부 "Wave-1 production unified limitation characterization"). 나중에 진짜로 green 이 되어도 exit code 는 그대로 0 이다 → **todo 카운트와 `✖` 목록을 대조**해야 한다.
  - #77: 여기 있던 `pass 14 / todo 14` 를 지웠다. 그 숫자는 2026-08-19 실측이었고 오늘은 `pass 15 / todo 13` 이며, 이 문서를 고치는 동안에도 다시 움직인다. **대조해야 할 것은 어떤 숫자가 아니라 todo 카운트와 `✖` 목록이 서로 맞는지다.** 숫자를 적어두면 그 숫자가 기준처럼 읽히고, 틀린 기준은 없는 기준보다 나쁘다.
- **프론트 단위 전수(`node --experimental-strip-types --test tests/unit/*.test.ts`)에서 빨간 파일이 전부 회귀는 아니다.** 실제 xterm 을 렌더하는 테스트는 module mock 과 asset stub 이 필요해 그 러너에서 반드시 실패하고, 전용 스크립트 `npm run test:unit:terminal-view-behavior` 에서 통과한다. **개수를 외우지 말고 목록을 도출할 것** — 그 스크립트의 파일 목록이 곧 "전수에서 실패해도 되는 집합" 이며, 둘이 어긋나면 그것이 신호다. 2026-09-19 실측: `terminalPasteUnifiedPath.test.ts`(#18 에서 신설)가 그 목록에 없어 전수가 3 fail 로 보였고, 같은 파일이 전용 러너에서는 10/10 이었다. 새로 만든 컴포넌트 렌더 테스트는 `tsconfig.test.json` 등록만으로 끝나지 않는다 — 이 스크립트에도 넣어야 한다.

- **소스 텍스트를 읽어 계약을 단언하는 테스트는 `src/` 전용이다. `dist/` 로 돌리면 깨진다.** `new URL('./X.ts', import.meta.url)` 로 형제 원본을 읽는데 `dist/` 에는 `.d.ts` 만 있고 `.ts` 소스가 복사되지 않기 때문이다. 해당 파일은 `grep -rl "new URL('./" server/src --include=*.test.ts` 로 열거한다 — 알려진 것은 `TerminalAuthorityController.test.ts`, `TerminalResourcePolicyCanary.test.ts`, `benchmarks/terminalFairnessCharacterization.test.ts`, `TerminalAuthorityProductionRegression.test.ts` 이고 **닫힌 목록이 아니다**(#77: 넷이라고 적혀 있었으나 실측은 그보다 많다). 전부 위 표의 커맨드(`npx tsx --test src/…`)로 돌려야 한다. 오늘 빌드본으로 실측하면 `node --test dist/services/TerminalAuthorityController.test.js` 는 4건, `…/TerminalResourcePolicyCanary.test.js` 는 10건이 `ENOENT` 로 실패한다 (2026-09-02). `TerminalResourcePolicyCanary.test.ts:29` 는 아예 `.ts` 원본의 실재를 `assert.equal(MODULE_PRESENT, true, …)` 로 단언하므로 설계상 `src/` 를 전제한다.
- **서버를 실제로 띄우는 테스트가 하나 있다.** `server/src/ws/terminalWireFormatBoot.test.ts` 는 임시 설정으로 `src/index.ts` 를 자식 프로세스로 부팅해 바이너리 협상 응답을 관측한다. 설정 파일에서 `config` 객체를 거쳐 라우터까지 이어지는 구간은 이 방식으로만 실행되며(`config` 가 모듈 최상위 `export const config = loadConfig()` 이고 `index.ts` 가 부트스트랩을 export 하지 않는다), 그 구간의 회귀는 `realtimeSchema` 가 `defaultObject` 라서 **에러 없이 조용히 `json` 으로 수렴한다**. 3케이스에 약 20초가 들고 케이스마다 인접한 두 포트(`PORT` 와 `PORT-1`)를 20000~40000 에서 잡는다. 저장소에는 아무것도 쓰지 않는데, **그것을 지키는 장치가 둘로 나뉘어 있다.** `server/data/` 아래 상태 파일들은 `process.cwd()` 기준 상대 경로이므로 `spawn` 의 `cwd` 가 지키고(`CommandPresetService.ts:18` 외 7곳), `server/certs/` 는 `BUILDERGATE_SERVER_ROOT` 가 가리키는 곳을 본다. 인증서가 이미 있고 유효하면 `SSLService.ts:123-137` 이 재사용만 하므로 변수를 빠뜨려도 당장은 쓰기가 없다(2026-09-03 실측). 인증서가 없으면 그 자리에 새로 쓰며(임시 루트에서 실측), 만료 시 동작은 `SSLService.ts:141-191` 의 코드 근거일 뿐 실측하지 않았다. **둘 중 하나만 챙기면 안 된다.**
- **스위트가 서로를 spawn 한다. 격리돼 있지 않다.** (아래는 확인된 것이며 닫힌 목록이 아니다)
  - `tools/wave3` 증거 스크립트들이 `server/src` 테스트, `frontend/tests/unit` 테스트, 다른 wave3 파일을 직접 실행한다.
  - **재귀 게이트**: `fair-readmission-closure-v3.admission-gate.test.mjs` 가 형제 closure 스위트 **20개 전부**를 `node --test` 로 재실행한다. 이것과 형제 20개를 함께 파일별로 돌리면 **중첩 2단계로 중복 실행**된다. **병합 전 2026-09-03 관찰에서 그 게이트는 red였다** — 내부 118초 예산을 넘겨 `ETIMEDOUT` 으로 끝난다(2026-09-03 실측, 2회). 형제 아홉만 셸에서 직접 돌려도 181.7초가 걸리고 그중 `fair-readmission-closure-v3.wave.test.mjs:107` 의 `captureFrozenProvenance` 한 호출이 88.7초를 쓴다. 종료 양상은 부하에 따라 흔들려서, 예산을 넘기기 전에 형제 단언 실패로 끝나기도 한다.
  - ⚠️ **게이트가 형제를 재실행할 때는 `NODE_TEST_*` 를 걸러야 한다.** `node --test` 로 도는 프로세스는 `NODE_TEST_CONTEXT` 를 자식에게 물려주고, node 의 재귀 가드가 `skipping running files` 경고만 남긴 채 **0개 실행 후 exit 0** 을 낸다. 그러면 `assert.equal(status, 0)` 이 공허하게 통과하고 **stdout 이 빈 채로 남는다** — 그것이 유일한 관측 가능한 흔적이다. `admission-gate` 는 `:62` 의 `env` 필터로 이것을 막으며, 그 한 줄이 없으면 게이트가 아무것도 검증하지 않는다. 같은 결함으로 공허하던 `boundary-gate.test.mjs` 는 2026-09-03 에 제거되었고 현재의 exact20 계약은 별도 agreed successor에서 명시적으로 채택했다. 삭제 wrapper의 별도120초/경계제외 정책이 무손실로 자동 흡수됐다고 해석하지 않는다.
  - `authority-promotion-evidence.test.mjs` 는 **Playwright E2E 까지 실행**한다 (`frontend/tests/e2e/wave3-terminal-authority-promotion.spec.ts`, `PLAYWRIGHT_BASE_URL=https://localhost:2222`, headless). 2222 에 서버가 없으면 `start.bat` 이 프로덕션 서버까지 띄운다 (아래 E2E 절의 `reuseExistingServer` 주의와 연결됨).
  - `fair-scheduler-decision.test.mjs` 는 테스트가 아니라 벤치마크 소스(`server/src/benchmarks/terminalFairnessCharacterization.ts`)를 실행한다.
  - **역방향도 있다**: `server/src/services/TerminalResourcePolicy.test.ts` 가 `tools/wave3/terminal-resource-policy-differential.ts` 를 `execFileSync` 로 실행한다.
- **server build 를 트리거하는 명령이 매우 많다.** (아래도 닫힌 목록이 아니다)
  - `npm --prefix server test` (= build + `dist/test-runner.js`)
  - 루트 `npm run test:daemon`
  - **`npx playwright test`** — `frontend/tests/e2e/wave1-split-characterization.spec.ts` 가 server `npm run build` 를 실행한다
  - `start.bat` / `tools/start-runtime.js` — dist 부재 시 **frontend → server** 순으로 빌드 (frontend 가 실패하면 server build 는 아예 도달하지 않는다)
  - **루트의 build 계열 스크립트 18개 전부** — `npm run build`(=`build:daemon-all`), `build:daemon-exe`, `build:pkg:*`, `build:{platform}` 등이 모두 `ensureBuildArtifacts()` 를 거쳐 server build 를 실행한다. CI(`release.yml`) 도 이 경로를 탄다. `ensureBuildArtifacts()` 역시 **frontend → server** 순이므로 위의 "frontend 실패 시 server build 미도달" 함정이 이 18개와 CI 전체에 적용된다
  - build 파이프라인: `prebuild: ensure-node-pty-windows-hide.cjs` → `tsc` → `write-fair-scheduler-source-provenance.mjs` → `write-fair-scheduler-evidence-bundle.mjs` → `cpSync(src/shell-integration → dist/shell-integration)`. 산출물은 gitignored `server/dist/**` 이며 추적 파일을 바꾸지 않는다.
  - **봉인된 소스를 고치면 authority 를 재발행해야 한다. 도구는 `node tools/wave3/fair-scheduler-authority-publish.mjs` 다.** 여섯 개 핀 소스(`terminalFairnessCharacterization.ts`, `fairSchedulerAuthorityLocator.ts`, `wsSendPolicy.ts`, `WsRouter.ts`, `TerminalResourcePolicy.ts`, `TerminalResourcePolicyCanary.ts`) 중 하나라도 바뀌면 `test:release-pipeline` 이 빨개진다. 순서는 **build → publish → build → verify** 이고, publish 출력의 `codec under measurement` 가 `binary` 인지 확인한다(아래 함정 5). publish 를 build 앞에 돌리면 **조용히 이전 generation 을 다시 발행한다**(실패하지 않는다). 2026-09-19 실측: 순서를 틀려 19/19 → 0/3 이 됐고, 되돌린 뒤 올바른 순서로 복구됐다.
  - **함정 5 (2026-10-26, MIG-BGSTAB-004) — 재발행 뒤에는 발행된 codec 이 `binary` 인지 반드시 확인한다.** 서버는 발행된 결정 파일의 `workload.codec` 이 `binary` 일 때만 터미널 출력을 binary 로 보낸다. 이 값이 없으면 **오류 없이 JSON 으로 동작한다**(일부러 그렇게 설계됐다). 0.10.21 준비 때 `WsRouter.ts` 를 고친 뒤 이 도구를 `--codec binary` 없이 돌렸고, 그때 도구의 기본값이 json 이었다. 그래서 0.10.21~0.10.23 은 세션이 많은 운영 환경에서 JSON 으로 동작했다. 결과는 재연결 급증(로그 하나에 79회, 이전 1~11회), 세션이 차례로 깜빡이는 현상, 입력 지연이었고, 0.10.24 에서 복구했다. 이 회귀를 가리키는 테스트(`terminalWireFormatBoot.test.ts` 의 `a stock config negotiates binary`)는 처음부터 빨갰지만, 릴리즈 전 검사에 들어 있지 않아 아무도 돌리지 않았다.
    - 지금 도구는 `--codec` 가 없으면 현재 발행된 codec 을 이어받고, 그 값을 읽지 못하면 멈춘다. 출력의 `codec under measurement: binary` 를 눈으로 확인한다. `json` 이 보이면 멈추고 이유를 찾는다.
    - codec 을 바꾸는 것은 데이터 전송 형식을 바꾸는 결정이다. 사용자 승인 없이 `--codec json` 을 넘기지 않는다.
    - `test:release-pipeline` 의 `MIG-BGSTAB-004 AC-1: the published authority resolves the data plane to binary` 가 이 실수를 막는다. 이 단언을 지우거나 약하게 바꾸지 않는다.
  - **벤치마크를 `--output` 으로 직접 돌려 재발행하려 하지 않는다.** 그렇게 하면 kiwi-coder 트리에 publication 을 쓰고 authority 트리는 갱신하지 않는다 — 실패하지 않으므로 알아채기 어렵다. 배포 소유 트리를 건드리는 절차는 **플래그에서 진입점을 추론하지 말고 전용 도구를 먼저 찾는다.**

  - **함정 3 (2026-09-19, #20 실측) — 재봉인은 조용한 창에서만 유효하다.** consumer 매니페스트는 카탈로그된 19개 소스 경로의 해시를 고정하는데, 그중 여럿은 다른 작업이 일상적으로 건드리는 파일이다. **봉인은 한 순간에만 유효하다** — 실측: 재봉인이 성공하고 몇 초 뒤 다른 레인이 `TerminalView.tsx` 를 편집해 곧바로 `source-hash-mismatch` 로 빨개졌다. 같은 날 두 번 있었다. 결함이 아니라 메커니즘의 성질이므로, **움직이는 파일에 다시 봉인하지 않는다** — 남의 반쯤 끝난 상태를 봉인하는 것은 모두가 볼 수 있는 빨간 해시보다 나쁘다. 시간 압박 아래 재봉인을 일정에 넣기 전에 알아둘 것.

  - **함정 4 (2026-09-19, #20 실측) — `--accept-*` 플래그를 보면 그 플래그를 넘기지 말고 열거된 것을 읽어라.** dry run 은 제거와 추가를 **diff 가 아니라 각각의 줄로** 출력한다. 실측: 교체 행 하나가 기존 행의 `applyBoundary` 를 다른 값으로 발명했고, 그대로였다면 **기존 결정의 의미 재라벨링이 승인된 재봉인을 타고 통과**했을 것이다 — 승인한 사람도 실행한 사람도 그 차이를 몰랐다. 잡힌 이유는 도구가 **요약하기를 거부**했기 때문이다. "한 행 변경" 으로 렌더했다면 일상적인 이동으로 보였을 것이다. **경계할 모양은 제거 하나 + 추가 하나가 쌍으로 보이는 것이다 — 쌍은 이동처럼 보이고 이동은 일상적으로 보인다.** 그리고 "이 변경들은 의도된 것" 이라는 승인은 **명시된 변경만** 덮는다. 도구가 그 밖의 것을 열거하면 같은 의도의 일부로 흡수하지 말고 승인자에게 돌아간다.

  - **함정 2 (2026-09-19, #112 실측)**: `tools/wave3/fair-scheduler-authority-publish.mjs` 는 **dist 산출물을 근거로 재현을 판정한다.** 봉인된 소스를 고친 뒤 **빌드 없이** 이 스크립트를 돌리면 stale dist 를 보고 "소스와 측정이 둘 다 재현됨" 이라 판단해 **같은 generation 을 그대로 둔 채 조용히 끝난다** — 아무 일도 안 했는데 성공처럼 보인다. 올바른 순서는 **build → publish → build** 두 번이다(두 번째 빌드가 증거 번들을 새 generation 으로 재동기화한다). 그래야 `OPS-BGSTAB-010` 의 compiled-canary 단언까지 green 이 된다.

  - **함정**: evidence-bundle 이 `docs/analysis/terminal-fairness-authority/` 의 sha256 매니페스트를 재검증하고 불일치 시 throw 한다 → **build 실패**. 그러면 위의 **테스트 명령·로컬 빌드·릴리스 빌드·CI 가 전부 깨진다.** 테스트 코드와 무관한 이유로 red 가 되므로, 테스트가 깨졌다고 진단하기 전에 build 로그를 먼저 볼 것.
  - 테스트만 돌릴 의도라면 cwd=`server/` 에서 `npx tsx src/test-runner.ts` (build 를 타지 않음). 단 이 러너는 `*.test.ts` 를 디스커버리하지 않으므로 이것만으로는 회귀 커버리지가 되지 않는다.

- **모놀리식 러너의 `SEC-MCP-001 AC-6` 실패는 환경 탓이 아니었다 (2026-09-19, #42 에서 해소).** 이 테스트가 실제 TLS 리스너를 **2222 에 바인딩**하고 그 포트를 "the exclusive test port" 라고 단언하고 있었다. 2222 는 이 저장소의 유일한 검증 포트이고 이 문서가 거기 서버를 띄우라고 요구하므로, **두 요구가 서로 모순**이었다 — 검증 환경을 갖춘 기계에서는 반드시 `EADDRINUSE` 로 실패한다. 그래서 몇 주 동안 "알려진 선재 실패" 로 상속됐고, 그 라벨은 **증상에는 정확하고 원인에는 틀렸다.** 위 #89 절의 반대 방향 사례다. 리스너를 ephemeral 포트(0)로 바꾸고 핸들이 실제로 보고한 포트를 단언하도록 고쳐서 지금은 **542/542 exit 0** 이며, 2222 가 떠 있는 채로 통과한다. 교훈: **테스트가 고정된 well-known 포트를 점유한다면 그 테스트를 의심할 것.**

**루트에는 `test` 스크립트가 없다** — `npm test` 는 루트에서 `Missing script` 로 실패한다. server 용은 `npm --prefix server test`. 루트의 test 스크립트 4개(`test:daemon`, `test:daemon:wave5`, `test:docs`, `test:integration:native-daemon`)는 전부 `tools/daemon/` 만 겨냥한다. 어느 한 명령을 돌리고 "테스트 통과"로 보고하지 말 것.

- **규칙**:
  1. 버그를 재현하는 실패 케이스 테스트 추가
  2. 버그 픽스 후 통과 케이스 테스트 추가
  3. 경계값(예: 설정 false일 때 기존 동작 유지) 테스트도 추가
  4. `makeAuthHarness` 등 기존 하네스 확장 시 모든 기존 테스트와의 호환성 유지

### E2E 테스트

- editor branch의 2026-09-03 관찰은 E2E37파일/651 project-expanded cases(Desktop217), unit92파일과 타입 미등재 사례를 기록했다. 이는 역사적 수치이며 현재 통합 수집 수/통과 증거가 아니다. 새 테스트는 실제 tsconfig 입력에 포함되는지 확인한다. frontend root tsc만으로 앱/테스트 타입 검증을 주장하지 않는다. **이유(2026-09-19 실측)**: `frontend/tsconfig.json`은 `"files": []`에 `tsconfig.app.json`/`tsconfig.editor.json`/`tsconfig.node.json`만 `references`로 얹은 solution 파일이다. `npx tsc --noEmit`(빌드 모드 `-b` 없이)은 이 파일 하나만 열고 파일이 0개이므로 참조된 프로젝트를 하나도 컴파일하지 않은 채 아무 진단 없이 exit 0 을 낸다 — "클린"과 "아무것도 안 검사함"이 출력만으로 구분되지 않는다. `tsconfig.e2e-ownership.json`은 root 의 `references`에도 없어 이 셋 중 어느 것을 돌려도 검사되지 않는다. 앱/테스트 타입을 실제로 검증하려면 `npx tsc -p tsconfig.app.json --noEmit`처럼 대상 프로젝트를 매번 명시해서 개별적으로 돌린다(현재 프로젝트: app, editor, node, e2e-ownership 넷 전부 별도 실행 필요).
- 기존 editor spec과 `workspace-ownership-validation.spec.ts`, `workspaceOwnershipFixture.ts`를 먼저 읽는다. 성공한 생성 응답의 ID만 소유하며 사용자/다른 테스트 workspace를 prefix나 quota 회복 목적으로 삭제하지 않는다. 시드는 각 spec의 소유권/초기상태 계약에 맞춰 만든다.
- 실제 브라우저는 검증된 외부 `https://localhost:2222`만 사용한다. 자동 webServer가 다른 인스턴스를 재사용하거나 시작하지 않게 검토하고, 앞뒤 health와 정확한 프로세스 정체성을 확인한다. 임의 포트로 우회하지 않는다.
- editor branch는 장시간 실행에서 서버 소실과 초기 seed 의존성을 관찰했다. 현재 실패 원인이나 고정 수명으로 단정하지 않는다. 실패 케이스가 달라진다는 이유로 제품 결함을 배제하거나 서버를 재시작하지 않는다. 실제 원시 로그·소유 상태로 원인을 조사한다.
- **2222 에 대한 Playwright 실행은 호스트 전역에서 한 번에 하나다. 실행 전 다른 `playwright test` 프로세스가 없는지 확인하고, 있으면 시작하지 않는다.** `workers: 1` 은 한 Playwright *프로세스* 안에서만 직렬화하며 두 프로세스에 대해서는 아무것도 하지 않는다. 동시에 도는 두 레인은 `test-results/`(Playwright 가 기동 시 통째로 지운다), workspace-ownership 레지스트리, 서버의 전역 workspace 목록과 라이브 세션 수를 공유한다 — 그래서 **한 레인이 다른 레인을 제품 결함처럼 보이는 이유로 실패시킬 수 있다.** 2026-09-19 실측: 한 레인의 기동이 다른 레인의 ownership 레지스트리를 실행 도중 삭제해 `ENOENT … test-results/.workspace-ownership/<runId>/run.json` → `AggregateError: Workspace ownership tracking failed` 로 끝났다. 단언은 전부 통과한 뒤 cleanup 경로에서 난 실패였다.
  - 사전 카운트를 **출력만 하고 진행하지 않는다.** 0 이 아니면 하드 스톱이다. 이 항목이 생긴 이유가 정확히 "4 를 보고도 시작한 것" 이다.
  - 충돌로 레지스트리가 지워지면 그 실행이 만든 workspace 가 남을 수 있다. 그때도 **prefix 로 지우지 않는다** — 생성 응답의 정확한 ID 를 실행 산출물에서 복구해 그 하나만 지우고, 복구할 수 없으면 남겨둔 채 보고한다.
  - **established 연결 수를 게이트로 쓰지 않는다.** 사용자가 `https://localhost:2222` 를 브라우저 탭으로 열어두면 WS 연결이 상시 유지되어 카운트가 영원히 0 이 되지 않는다. 2026-09-19 실측: `playwright test` 프로세스가 하나도 없는 상태에서 established 가 12 였다. 카운트는 레인과 사용자 브라우저를 구별하지 못하므로, 0 을 요구하는 게이트는 모든 레인을 무기한 정지시킨다. 게이트는 **프로세스 유무**로 판정한다: `pgrep -af "playwright test"` — **단, 체커를 자기 결과에서 걸러낸다**(`| grep -v pgrep`). 패턴을 감싸는 bracket trick(`[p]laywright`)은 같은 명령줄 안에 그 리터럴이 다시 등장하는 순간 무너지므로 해법이 아니다. 2026-09-19 에 이 자기매칭이 서로 다른 모습으로 두 번 물었다: 한 번은 워처가 영원히 기다려 인내처럼 보였고, 한 번은 실행 명령 안의 preflight 가 자기 자신의 `npx playwright test …` 텍스트를 보고 진행해야 할 실행을 중단시켰다. **증상이 정반대라서 같은 버그로 보이지 않는다.** 카운트는 진단 정보로만 남긴다.
  - **게이트를 `&&` 로 엮지 않는다. 하나를 고른다.** 2026-09-19 실측: 한 레인의 preflight 가 연결 수 검사와 프로세스 검사를 `&&` 로 묶었고, *옳은* 프로세스 검사가 *틀린* 연결 수 검사에 가려졌다. 안전 검사를 쓸 때의 본능은 조건을 더하는 것이지만, **연언으로 묶인 게이트는 가장 취약한 항만큼만 쓸 만하다.** 덧붙인 조건이 안전을 더하는 것처럼 보여도 실제로는 오작동 지점을 하나 더 만든다.
  - 게이트를 통과했다는 것이 게이트가 작동한다는 뜻이 아니다. 같은 레인이 네 번 통과했는데 네 번 모두 마침 연결 수가 0 이었을 뿐이다 — **브라우저 탭이 없을 때만 맞는 신호는 게이트가 아니라 우연이다.**
  - 다른 레인의 실행이 진행 중일 때 인증된 delete 를 쏘지 않는다. 그 delete 가 상대 spec 과 경합하는 것이 Workspace-1 급 손상이 나는 경로다.
- UI 동작 수정의 E2E 증거와 단위 검증을 구분한다. 스크린샷은 `.playwright-mcp/`, 시나리오는 실제 로그인→기능→종료 흐름을 따른다. 실제 실행은 AGENTS의 포트/프로세스/원본 보존 사전검토 이후다.
## 이슈 관리 규칙 (2026-11-30, 사용자 지시)

**여러 컨트리뷰터가 이 저장소에서 함께 작업한다.** 같은 기능을 두 사람이 따로 구현하지 않도록, 모든 기능 작업은 GitHub 이슈로 추적한다.

### 라벨

| 라벨 | 뜻 | 붙이는 시점 |
|---|---|---|
| `기능로드맵` | 앞으로 구현할 기능 | 새 기능 이슈를 등록할 때 |
| `진행중` | 누군가 지금 구현하고 있다 | 구현을 시작하기 전 |
| `구현완료` | 구현을 마쳤다 | 이슈를 닫을 때 |

### 절차

1. **새 기능은 반드시 이슈를 먼저 등록한다.** 이슈 없이 기능 구현을 시작하지 않는다.
2. **구현 전에 기존 이슈를 검색한다.** 열린 이슈와 닫힌 이슈에서 같은 기능, 또는 같은 파일·요구사항을 건드리는 이슈를 찾는다.
   - `진행중` 라벨이 붙은 이슈와 겹치면 중복으로 구현하지 않는다. 그 이슈에 댓글로 담당자에게 묻고 답을 기다린다.
   - 기존 이슈와 충돌하는 부분(같은 요구사항을 다른 방향으로 바꾸는 경우 등)이 있으면 착수 전에 두 이슈에 그 사실을 적는다.
   - 검색 예: `gh issue list --state all --search "<키워드>"`, `gh issue list --label 진행중`
3. **구현하는 동안에는 반드시 `진행중` 라벨을 붙인다.** 코드를 고치기 전에 붙이고, `기능로드맵` 라벨은 뗀다: `gh issue edit <N> --add-label 진행중 --remove-label 기능로드맵`
4. **완료하면 `구현완료` 라벨을 붙이고, 댓글을 달고, 이슈를 닫는다.** `진행중` 라벨은 뗀다.
   - `gh issue edit <N> --remove-label 진행중 --add-label 구현완료`
   - 댓글에는 바꾼 내용, 커밋, 관련 요구사항 ID, 검증 결과를 적는다.
   - 일부만 끝났으면 닫지 않는다. 남은 일을 댓글에 적고 `진행중` 라벨을 유지한다.

## 릴리즈 규칙 (2026-11-30, 사용자 지시)

1. 릴리즈 노트는 `docs/release-note/v<버전>.md` 에 쓴다. 릴리즈 워크플로가 이 파일을 GitHub 릴리즈 본문으로 올린다.
2. 형식은 `# BuilderGate v<버전>` 아래 `## English` 를 먼저, `## 한국어` 를 다음에 둔다. 두 언어는 같은 내용을 담는다.
3. 언어마다 `Added` · `Changed` · `Fixed` · `Performance`(`추가` · `변경` · `수정` · `성능`) 중 해당하는 절만 둔다. 항목은 굵은 한 줄 요약과 설명으로 쓰고, 끝에 요구사항 ID 와 이슈 번호를 붙인다.
4. 릴리즈 커밋(`release: <버전> — <한글 요약>`)에는 `package.json` · `package-lock.json` 버전, README 의 버전 예시, 릴리즈 노트를 함께 넣는다. `npm run test:release-pipeline` 이 통과한 뒤 `v<버전>` 태그를 푸시한다.

## 작업 로그 및 보고서

모든 작업은 완료 시 아래 두 가지를 기록한다.

### 1. 작업 로그 (JSONL)

- **경로**: `docs/worklog/{yyyy-mm-dd}.jsonl`
- **형식**: 한 줄에 하나의 JSON 객체
- **필드**:
  ```json
  {
    "timestamp": "ISO8601",
    "request": "사용자 요청 원문",
    "analysis": "문제 원인 분석 요약",
    "solution": "해결 방법 요약",
    "files_changed": ["변경된 파일 목록"],
    "commit": "커밋 해시 + 메시지"
  }
  ```

### 2. 수정 완료 보고서 (Markdown)

- **경로**: `docs/report/{yyyy-mm-dd}.{작업-내용-제목}.md`
- **내용**: 이슈 설명, 문제 원인, 해결 방법, 변경 파일, 커밋 정보

### 3. 기록 및 검증 절차

1. 작업 완료 후 Haiku 서브에이전트로 보고서 + JSONL 작성
2. 두 개의 Haiku 서브에이전트가 각각 보고서/로그를 검증 (A+~F 등급)
3. 모든 등급이 A+가 될 때까지 반복 개선

### 4. CLI 도구 사용법

```bash
# 작업 로그 추가
node tools/worklog.mjs add \
  --request "사용자 요청" \
  --analysis "문제 원인 분석" \
  --solution "해결 방법" \
  --files "file1.ts,file2.tsx" \
  --commit "abc1234 fix: 커밋 메시지"

# 오늘 로그 조회
node tools/worklog.mjs list

# 특정 날짜 로그 조회
node tools/worklog.mjs list 2026-04-03
```

### 5. 예외: snoworca-* 스킬 작업

`snoworca-*` 접두사 스킬을 통해 수행한 작업은 스킬 자체가 completion-report를 생성하므로 **별도 수정 완료 보고서(docs/report/)를 작성하지 않는다.** 단, JSONL 작업 로그는 기록한다.

## API (주요)

| Method | Endpoint | Purpose |
|--------|----------|---------|
| POST | `/api/sessions` | 세션 생성 |
| DELETE | `/api/sessions/:id` | 세션 삭제 |
| WS | `/ws` | PTY 입력·출력·resize (구 `/:id/input`·`/:id/stream` 대체) |
| GET | `/api/sessions/:id/files` | 파일 목록 |
| GET | `/health` | 상태 확인 |

# SpecKiwi SRS workflow v1.18
Written by speckiwi 5.12.3.

This repository uses `docs/spec/` as the required source of truth for requirements.

SpecKiwi tool check (once per session, before the first SpecKiwi call):
1. Run `speckiwi --version`. If the command is not found, check `node --version`: SpecKiwi needs Node.js 22 or newer, so below 22 stop and report rather than changing the Node installation. Otherwise install the CLI with `npm install -g speckiwi@latest` and run `speckiwi --version` again; if the global install is refused, report it instead of retrying with elevated rights.
2. Compare the installed version with the `Written by` version above.
   - If the CLI is older, read `npm view speckiwi version` and run `npm install -g speckiwi@latest` only when that version is newer than the installed CLI; never install an older version over it. If npm has nothing newer, keep the installed CLI, report the difference, and run neither `speckiwi init` nor `speckiwi upgrade` with it: an older CLI rewrites this block, the rules documents and the agent setup back to its own version.
   - If the CLI is newer, this block, the rules documents and the skills are out of date: tell the user and propose `speckiwi upgrade`, show `speckiwi upgrade --dry-run` first, and upgrade only when the user agrees. It never edits requirements, but it rewrites AGENTS.md, CLAUDE.md and other tool-owned files and may remove the project's own skill copies and its `.mcp.json` speckiwi key. Those removals are changes to commit, after which each collaborator needs `speckiwi init` on their machine; `speckiwi upgrade --project-install` keeps the project copies instead.
3. If no directory from the working directory up to the git top level holds `docs/spec/00.index.md` and none exists elsewhere in the repository, the project has no SRS yet: propose `speckiwi init` at the git top level and run it only when the user agrees, showing `speckiwi init --dry-run` first, because init creates the SRS there, rewrites AGENTS.md and CLAUDE.md, writes git and agent hooks, installs the global skills and registers the MCP server at user scope. If no SpecKiwi MCP tools are listed in the session, propose the same `speckiwi init` — it registers the MCP server at user scope for Claude Code and Codex — run it only when the user agrees, then ask the user to restart the agent session; if init reports that registration as already present (`skipped`) while the SpecKiwi MCP tools are still missing, stop and report instead of running init again.
4. Every SpecKiwi MCP reply carries `mcpWorkspace.packageVersion`. If it differs from `speckiwi --version`, ask the user to restart the session once; if they still differ, report both versions before relying on behavior this block describes.

Before making any code, test, or documentation change, agents MUST:
1. Read `docs/spec/00.index.md`.
2. Find the relevant Requirement ID in the scope SRS files (MCP `search_requirements`, CLI `speckiwi search`). Search in both languages: put the words you would search for and their equivalents in the other language into the same query string (add English words to a Korean request; add Korean words to an English request or to a requirement you are writing in English).
3. Mention the Requirement ID in the work summary.
4. If no matching requirement exists, stop and ask whether to create/update an SRS requirement first.

Requirement metadata has two separate lifecycle fields:
- `Status` tracks implementation and verification progress.
- `Stability` tracks requirement maturity and change-control maturity.

Agents MUST stop before implementing a non-discarded requirement with `Stability=draft` or `Stability=deprecated` unless the user explicitly overrides that workflow.

TDD principle:
- Agents MUST follow TDD for behavior changes: write or update a failing automated test for the relevant Requirement ID before implementation, make the smallest change to pass, then refactor while keeping tests green.
- If no meaningful automated test can be written, agents MUST stop before implementation and explain the exception and alternative verification evidence.

Work-mode and the TDD First (tdd) workflow:
1. Before starting work, read the persisted work-mode with the MCP `get_work_mode` tool, or CLI `speckiwi mode` when MCP is unavailable (stored in `docs/spec/steps/state.md`). When no mode is set the mode is wait and the sdd (SRS-first) rules in this document apply.
2. Switch modes with the MCP `set_work_mode` tool (mode plus an optional activeTask for vibe/tdd) or CLI `speckiwi mode <value>`. Any mode may switch to any other of sdd, vibe, wait, and tdd; a switch drops the Active Task line unless it moves to vibe or tdd naming a task, and an out-of-enum value is rejected with INVALID_MODE.
3. When the mode is `tdd`, step-scoped work follows the TDD First cycle: record EARS acceptance lines (`AC-<n>: WHEN … THE SYSTEM SHALL …`) in `docs/spec/steps/<task>/intent.md` under `## Acceptance` and check them with `speckiwi step validate`, translate them into failing tests and confirm they fail, implement the smallest change to green, run regression, then synthesize the step SRS and promote the step requirement with verification evidence. A step SDS (`design.md` per the installed SDS-MD Authoring Rules, `docs/rule/SDS-MD-Rules-v2.6.0.md`) is written only when the user asks for one.
4. tdd gates (all mandatory): no test before the step's acceptance contract exists — `STEP_ACCEPTANCE_MISSING` refuses a step without it; commit tests first and never weaken a test to reach green; never promote a step requirement without verification evidence.
5. In tdd mode the rule "do not implement behavior not covered by an SRS requirement" is satisfied for step-scoped work by the step's acceptance lines plus the mandatory post-hoc promotion, and in vibe mode by the step SRS synthesized before the commit (item 7); body-scope work keeps the sdd rules in this document.
6. Edits to existing body requirements and large architecture changes stay in sdd mode — never route them through a tdd step.
7. When the mode is `vibe`, code may come first for the Active Task, so the TDD principle and the stop-and-ask rule above do not hold that task back; the step SRS MUST still be synthesized (MCP `synthesize_step_srs`, or CLI `speckiwi step synthesize <task>` when MCP is unavailable) before the commit that lands the task, and before that synthesis, and before any earlier commit that carries the task's code, write the step's acceptance lines in its `intent.md` (one for any tagged code no line covers yet) and fill each `@step <task-name>:` tag with the AC numbers its code implements, because the synthesis copies the tags and never rewrites an existing step SRS; `check_vibe_gate` (CLI `speckiwi vibe-gate check`) only confirms that the Active Task's step directory exists, not that the synthesis ran. Switch to vibe only when the user asks for it.
When `get_work_mode` reports `codeComments: off`, write no explanatory comment in code you write or change: keep the trace tags with the AC numbers the code implements (`@req <REQ-ID> AC-<n>`, or `@step <task-name>: AC-<n>` for step work; the tag alone on its line), the `<REQ-ID> AC-<n>` citations on test lines and the directive comments a language or tool needs, and leave existing comments in place. Trace tags carry those AC numbers whatever the setting. Change the setting only when the user asks, with MCP `set_code_comments` (CLI `speckiwi comments on|off` when MCP is unavailable).

Scope SRS document naming:
1. A scope SRS document is named `docs/spec/{NN}.{scope-slug}.srs.md`, where `{NN}` is a two-digit ordering number. The full rules are in `docs/rule/SRS-MD-Rules-v2.8.0.md` §5.2.
2. Allocate `{NN}` as one above the highest number already present among the project's scope documents. The first scope document of a project is `01`, the next `02`. Do not number by tens.
3. Never reuse a number another scope document holds, and never renumber an existing document.
4. Prefer `speckiwi scaffold-scope <Name>:<PREFIX> --apply`, which allocates the number and registers the document in both index sections in one operation, over writing the file and the index rows by hand.

Agents MUST NOT:
- Implement behavior that is not covered by an SRS requirement (the tdd and vibe items above say how step-scoped work is covered).
- Create an alternate requirements source outside `docs/spec/`.
- Change an existing requirement's ID by hand.
- Mark requirements as verified without evidence.
- Flip several requirements to `verified`, or empty the Active Target, in one operation without per-requirement evidence and stability gate checks.

Parallel worktrees that agreed their Requirement ID numbers beforehand pass the agreed free number to MCP `add_requirement` as `requirementId` (CLI `add-requirement --requirement-id`); the tool checks it against this checkout only, so the agreement itself is what keeps worktrees apart.
Branches that agreed acceptance criterion numbers the same way pass an agreed criterion number to MCP `append_acceptance_criterion` as `acId` (CLI `append-ac --ac-id`); the tool checks it against this checkout only.

When SpecKiwi MCP tools are available, agents MUST use them for requirement lookup and safe SRS updates. Normal target-scoped SRS mutations go through MCP only: the `speckiwi` CLI diagnoses installation, version and configuration (see the tool check above) and is not a normal replacement for an MCP mutation. Four target-scoped SRS mutations may use the CLI: registering an unregistered target, which the target workflow below names, and renaming a target (`speckiwi rename-target`), setting a target's status (`speckiwi set-target-status`) or repairing references that a moved file or a discarded requirement left stale (`speckiwi repair references`), which have no MCP tool; a worktree where no agent session can start is written with the CLI run from that worktree (Per-call workspace root item 4), and a nested SRS root where no agent session can start is written with the CLI run from that directory (Per-call workspace root item 7); a session that `declare_working_root` answered `matched: false` does the SRS reads and writes and the run-record calls of that run with the CLI run from its checkout (Per-call workspace root item 4); the CLI forms this block gives for work-mode, code-comment, step and ID-collision repair commands are for when MCP is unavailable. CLI reads remain available for lookup while MCP is being repaired.

Per-call workspace root:
1. The MCP server binds once, at startup, to the nearest directory at or above its working directory that holds `docs/spec/00.index.md` — never the home directory — and writes SRS only there.
2. The `workflow_*` family accepts an optional absolute `workspaceRoot` on every tool, and the `orchestrate_*` family on every tool except `orchestrate_replay_apply` and `orchestrate_preflight`.
3. The SRS query tools also accept it: `list_requirements`, `search_requirements`, `get_requirement`, `validate_spec`, `summarize_target`, `get_active_target`, `list_targets`, `list_roadmap_items`, `get_roadmap_item`, `check_roadmap`, `list_completed_work`, `validate_step`, `get_work_mode`, `check_vibe_gate`, `list_dirty_edges`, `list_compat_edges`, `list_steps`, `check_sds`, `check_test_sufficiency` and `check_review_round` — each reading the named checkout and writing nothing.
4. Every other tool refuses `workspaceRoot`, including every tool that writes under `docs/spec` or allocates a Requirement ID: writes stay in the checkout the MCP server was started in, because a write that omitted the argument would land in that checkout unnoticed and an orchestrator lane sharing the server could write its own worktree's SRS. Run those from a session started in that checkout; to write in a worktree, start an agent session in that worktree, and repair IDs that collide between branches at merge with the duplicate Requirement ID repair workflow below. The server binds once, when the session starts, so moving into a worktree during the session leaves it bound to the checkout it started in. When no agent session can be started in a worktree, as in an automated subagent flow, a `speckiwi` CLI mutation run with that worktree as its working directory, not pointed at it with `--root` from elsewhere, is the sanctioned way to write that worktree's SRS: confirm the checkout from `workspace.root` of `speckiwi doctor --json` run there instead of from `mcpWorkspace`. An orchestrator run keeps its own rule: a lane defers its SRS writes with `--defer-srs-mutation`, and a run rooted in a worktree is opened by a session started there. A session working in a root other than the server's (a worktree, or an SRS root below the git top level) first passes `workspace.root` of `speckiwi doctor --json` run there to MCP `declare_working_root`; when the roots differ, the server refuses its own writes and every `workflow_*` or `orchestrate_*` call that takes `workspaceRoot` and omits it, until the startup root is declared again or the session restarts. A session answered `matched: false` does the SRS reads and writes and the run-record calls of that run with the `speckiwi` CLI run with that checkout as its working directory, not pointed at it with `--root`, confirming the checkout from `workspace.root` of `speckiwi doctor --json` run there; for that session this replaces the rule that agents use MCP for requirement lookup and SRS updates when it is available.
5. An accepted `workspaceRoot` MUST be the absolute git top level of a worktree of the same repository; a refused call names its reason.
6. Agents MUST confirm workspace identity from the `mcpWorkspace` envelope — `workspaceRoot` plus `rootSource` — before any target-scoped read or mutation. `rootSource` reads `per-call-workspace-root` exactly when a supplied `workspaceRoot` passed every gate, `server-cwd-discovery` when the server found the SRS from its working directory, and `unbound` when it found none. An unbound server answers every call with `MCP_WORKSPACE_UNBOUND` and creates nothing: start the agent session (or set the MCP server's working directory) in the project directory, propose `speckiwi init` there first if the project has no SRS yet (tool check item 3), then restart the session. On the CLI path of item 4 the identity is `workspace.root` of `speckiwi doctor --json` instead.
7. Keep `docs/spec/` at the git top level: one SRS at the git top level is the supported layout. Below it, evidence references cannot name files outside it, code trace paths and `@req` checks see only it, `speckiwi init` installs no pre-commit hook there, the orchestrator preflight refuses it, and the `kiwi/` pipeline journal can split between it and the git top level; `speckiwi doctor` reports the layout. A sub-directory that holds its own `docs/spec/00.index.md` is a separate SRS root that a session bound elsewhere does not read: there MCP `get_requirement` and CLI `show` answer NOT_FOUND and name the other SRS roots of the repository, the first five of them. Read and write it, and run `kiwi-pm` on it, from an agent session started in that directory; where no agent session can start, the `speckiwi` CLI run from that directory, not pointed at it with `--root` from elsewhere, writes it, as for a worktree in item 4. A session bound elsewhere that `declare_working_root` answers `matched: false` follows item 4.

Current work status workflow:
1. Read the active target with MCP `get_active_target`, or CLI `speckiwi active-target --json` if MCP is unavailable.
2. If `activeTarget` is empty, report that no active target is set and ask which target to use before making target-scoped changes.
3. Read `summary.countsByStatus`, `summary.countsByStability`, `summary.stabilityBlockers`, `summary.stabilityWarnings`, and `summary.newWorkCandidates` before selecting work.
4. Read open work with MCP `list_requirements` for `status=in_progress`, `status=blocked`, and `status=implemented`; CLI fallback is `speckiwi list --status <status> --json`.
5. Check missing verification evidence through `summary` or MCP `summarize_target` before saying work is complete.
6. Read recent completed work with MCP `list_completed_work`; CLI fallback is `speckiwi completed-work --json`.

Next target authoring workflow:
1. If the user asks to set the next target, first read the current Active Target and Target Map.
2. If the target is not registered, register it with MCP `set_active_target` (`create: true`) or CLI `speckiwi set-active-target <target> --create`.
3. If the configured MCP/CLI cannot register the target, stop before target-scoped SRS changes and report the tool gap, unless the user explicitly authorizes a minimal SRS-MD patch.
4. After target assignment, confirm the resolved Active Target with MCP `get_active_target`, or CLI `speckiwi active-target --json` if MCP is unavailable.
5. When the user provides a target goal, record it with MCP `set_target_goal`. Recording a goal is a mutation, so it waits for MCP rather than moving to the command line; if MCP cannot be repaired, report the gap instead.
6. `add_requirement` files a new requirement under the Active Target when `target` is omitted; pass the target explicitly when in doubt.
7. If the user provides an explicit different target for a requirement, the explicit target wins over Active Target.

Merge-time duplicate Requirement ID repair workflow:
1. Run `speckiwi validate --json` or MCP `validate_spec` first. Use repair only when `SRS-E002` duplicate Requirement ID diagnostics exist, or when a named duplicate ID is confirmed in parsed diagnostics.
2. Resolve normal Git conflict markers before repair. Then run MCP `diagnose_requirement_id_collisions` or CLI `speckiwi repair requirement-id-collisions diagnose --json`.
3. Select explicit keep and rename occurrences by `filePath`, `headingLine`, and `blockHash`. A duplicate ID alone is never enough to write.
4. Create a dry-run plan with MCP `plan_requirement_id_collision_repair` or CLI `speckiwi repair requirement-id-collisions plan --duplicate-id <id> --keep <file:line:blockHash> --rename <file:line:blockHash> [--replacement-id <id>|--allocate-next] --write-plan <path> --json`. Each ambiguous reference of the plan carries an `origin` saying which side of git history wrote the line; it is a hint that does not decide what a line means, and while ambiguous references remain the plan warns with SRS-W088 that apply will refuse them until each is named with `--reference-edit` or `--keep-reference`.
5. Apply only from the explicit plan or equivalent explicit mapping with MCP `apply_requirement_id_collision_repair` or CLI `speckiwi repair requirement-id-collisions apply --plan <path> --json`. `--ignore-lock` is allowed only on apply and bypasses only the SRS mutation lock. After apply, change each code or test line in `followUp.codeReferences` that meant the renamed requirement to its replacement id by hand (SRS-W087); the rows in `followUp.historyReferences` are in the Completed Work Log, which is never edited by hand, so report those completed-work rows to the user; and check the requirements in `followUp.rewordedRequirements` for a Change Note.
6. Do not use collision repair for general renumbering, gap filling, ID beautification, bulk archive, bulk finalize, or Status/Stability changes. When two duplicate logical requirements should be merged or discarded, first repair IDs to uniqueness, then use separate guarded SRS mutations for discard, supersedes, Status, Stability, AC, or evidence changes.
7. Do not hand-edit Requirement IDs. If the user explicitly authorizes a degraded SRS-MD patch, limit it to the selected occurrence and explicitly mapped references.
8. Finish with `speckiwi validate --fail-on-warning --json`, `speckiwi summary --target <target> --json` (MCP `summarize_target`), and `speckiwi links check --json` (CLI only). Evidence must show duplicate IDs are zero and ambiguous references were reported or explicitly mapped.

The Completed Work Log — inline in `docs/spec/00.index.md` §7 and its split history file `docs/spec/91.completed-work-log.md` — is a read-only summary for agents; add rows only with MCP `add_completed_work`, never by hand. Requirement Block status, Acceptance Criteria, Verification Evidence, and Change Notes remain the source of truth for completion.

<!-- /SpecKiwi SRS workflow -->

## 작업 강도 방침 (2026-09-18, 사용자 지시)

**이 저장소는 상용 솔루션이 아니라 오픈소스다. 기능에 큰 문제가 없으면 정교하게 만들지 않는다.**

- **속도를 우선한다.** 완결성보다 진행이 중요하다.
- **리뷰 라운드는 기본 1회.** 실제 기능 결함(사용자가 겪는 동작 문제)이 나왔을 때만 추가로 돈다. 기록 정확성·문서 표현·계측기 정밀도 문제로 라운드를 반복하지 않는다.
- **발견한 모든 것을 이슈로 만들지 않는다.** 범위 안이고 작으면 그 자리에서 고치고, 범위 밖이면 보고서에 한 줄로 남긴다. 별도 이슈는 **실제 기능 결함이거나 다른 작업을 막을 때만** 세운다.
- **검증 장치의 정밀도를 목적으로 삼지 않는다.** 테스트가 실제 결함을 잡을 수 있으면 충분하다. 변이 테스트·대조군·봉인 검증은 **안전 임계 경로에서만** 요구한다.
- **"충분히 좋다" 를 받아들인다.** 잔여와 한계는 기록하되, 그것을 닫으려고 작업을 연장하지 않는다.
- **런타임 의존성은 묻지 않고 추가한다.** 필요한 패키지(예: `@xterm/addon-webgl`)는 승인을 기다리지 말고 바로 추가하고 진행한다. 설치한 패키지와 이유는 커밋 메시지에 남긴다.

이 방침은 이 파일의 다른 규칙(TDD, SRS 워크플로, 안전 규칙)을 대체하지 않는다. 다만 **어디까지 파고들 것인가**에 대한 기본값을 낮춘다.

## 유계 링 버퍼는 "없음" 과 "밀려남" 을 구별해 주지 않는다 (2026-09-19)

**디버그 링은 400건(`MAX_CLIENT_DEBUG_EVENTS`)에서 감기고 페이지 전역이다** — 배열 하나를 읽을 때 session 으로 거를 뿐이다. 700줄을 뽑으면 그보다 훨씬 많은 이벤트가 발생하므로 **attach 시점 이벤트는 전부 축출된다.**

실측(2026-09-19): 8회 실행의 덤프가 매번 정확히 400건이었고 전부 전달 마지막 ~1.2초 구간이었다(`terminal_delivery_ack_attempted` ×309, `live_output_received` ×91). 캡을 제거하자 857–982건이 되었고 그제서야 attach 창이 보였다.

귀결: **대량 출력 뒤에 `hidden_output_recovery_*` 나 `visible_output_resync_*` 가 링에 없다는 것은 그 경로가 동작하지 않았다는 증거가 아니다.** 링이 담지 못했다는 증거다. 이것은 null-instrument 규칙과 같은 실패 모양이다 — 볼 수 없는 창에 대해 **확정적이고 완전해 보이는** 답을 낸다.

- 링으로 무언가의 **부재**를 주장하기 전에, 덤프 건수가 캡과 같은지 본다. 400이면 그 덤프는 잘린 것이고 부재를 주장할 수 없다.
- 부재를 봐야 하는 조사에서는 캡을 제거하거나 출력량을 캡 아래로 줄인다.
- **계측기의 포화가 가설과 같은 서명을 낼 때가 가장 위험하다.** 2026-09-19 실측: 서버 replay 링이 12회 전부 256(상한)이라 `subscribe-begin` 이 하나도 안 보였는데, 마침 찾던 가설이 "아무 흔적도 남기지 않고 포기하는 경로(Path C)" 였다. **빈 읽기 12건이 그 가설의 확증 12건처럼 보인다.** 부재가 가설과 일치하면 부재를 읽고 싶은 압력이 최대가 되므로, 그때야말로 포화 여부를 먼저 본다.
- 전역 링을 리로드 직후에 한 번 읽는 것으로는 이 질문에 답할 수 없다. **세션 단위 캡처**(`enableDebugReplayCapture`)를 쓰거나, 리로드 구간에 걸쳐 반복 폴링하며 중복 제거로 누적한다.
- **가까이서 관측하면 사라지는 현상이 있다.** 같은 빌드·무변경 상태에서 4/12 였던 분기가 텔레메트리 `fetch` 하나를 추가하자 12/12 가 되었다. 타이밍에 민감한 현상은 관측 행위가 교란하므로, 재현되지 않는다고 없는 것으로도, 한 번 봤다고 있는 것으로도 취급하지 않는다 — **쫓기 가장 어렵고, 봤다고 스스로를 설득하기 가장 쉬운 종류다.**
- **이벤트 종류 자체가 실패만 기록하는 경우가 있다.** 2026-09-19 실측: 브라우저의 checkpoint 디버그 이벤트 12종이 전부 `_rejected`/`_deferred`/`_ignored`/`_refused`/`_blocked`/`_incomplete` 계열이고 **성공 이벤트가 존재하지 않는다.** 그러므로 "링에 checkpoint 이벤트가 없다" 는 "그 경로가 돌지 않았다" 와 "깨끗이 돌았고 원래 아무 말도 안 한다" 를 구별하지 못한다. 부재를 읽기 전에 **그 사건의 성공 케이스에 해당하는 이벤트 종류가 애초에 존재하는지** 열거해서 확인한다.
- **버퍼 길이 같은 단일 숫자로 결과를 판정하지 않는다.** 같은 실측에서 `normalLength: 28` 이 "뷰포트를 복원함" 과 "아무것도 복원하지 않음" 두 가지를 동시에 의미했다 — 새 xterm 은 어느 쪽이든 정확히 `rows` 줄이기 때문이다. 숫자가 같다고 현상이 같은 것이 아니다.

## 단언을 쓸 때 "이것을 만족시키는 가장 값싼 것은 무엇인가" 를 묻는다 (2026-09-19)

내용 동일성 규칙과 단일 숫자 규칙은 **좋은 단언이 어떻게 생겼는지**는 말해주지만 **약한 단언을 어떻게 알아채는지**는 말해주지 않는다. 2026-09-19 의 약한 형태 셋은 전부 리뷰를 통과했다.

셋을 잡아낸 것은 매번 같은 동작이었다 — **그 단언이 *주장하는* 것이 아니라 *허용하는* 것을 측정한 것.**

| 약한 형태 | 무엇이 그것을 만족시켰나 |
|---|---|
| `normalLength > floor` | 아무것도 복원되지 않은 채 새 출력이 쌓이기만 해도 28 → 129 |
| `hasSelection()` 이 true | `getSelection()` 이 빈 문자열인 상태 |
| overlap > 0 | 709줄 중 우연히 동일하게 해시되는 빈 줄 **한 줄** (`overlap=1/709`) |

**방법**: 단언을 쓸 때 "이것을 만족시키는 **가장 값싼** 것은 무엇인가" 를 묻고, **그 값싼 것이 실제로 일어나는지 측정한다.**

**이 방법은 "가장 값싼 것" 을 정직하게 고를 때만 작동한다.** 자기 단언에 애착이 있으면, 마침 그 단언이 배제하는 값싼 사례를 떠올리고, 일어나지 않음을 확인하고, 전보다 더 확신하게 된다 — 방법이 고무도장으로 뒤집힌 것이고, **그 실패는 방법이 작동하는 것과 똑같이 보인다.**

무는 것은 질문이 아니라 **답이 측정 가능했고 실제로 측정했다는 사실**이다: 28→129 probe, `hasSelection()` 옆에서 `getSelection()` 을 읽은 것, overlap 을 임계값으로 치지 않고 숫자로 출력한 것. **값싼 사례를 측정할 수 없으면 그 질문은 결과가 아니라 안심을 낳는다.**

 세 번 다 일어났다. 결함이 가르쳐 주기를 기다리지 않고 작성 시점에 물을 수 있는 질문이다.

## 결함을 측정한 것인지 구성(configuration)을 측정한 것인지 구별한다 (2026-09-19)

**측정이 정확하고, 재현되고, 메커니즘과 일치해도, 그것이 결함이 아니라 설정된 동작을 기술하고 있을 수 있다.**

실측: 새로고침 뒤 scrollback 이 사라지는 것을 4라운드에 걸쳐 32/32 로 재현했다. viewport-only 페이로드를 찾고, `truncated: false` 를 확인하고, 스냅샷이 도착·적용·ack 되고도 28 인 것을 확인했다. 전부 옳았다. **그러나 그것은 legacy authority 경로가 설계대로 동작하는 모습이었다** — 체크포인트 election 은 이미 완전히 구현되어 있고, 모드 캐스케이드가 `legacy` 에서 무조건 return 하기 때문에 도달하지 않을 뿐이었다.

- **반복 횟수는 이 둘을 구별해 주지 않는다.** 32회가 32회 모두 같은 구성을 관측한 것이다. 추가 실행으로는 절대 드러나지 않는다.
- 증상에서 아래로 읽어 내려가면 그 게이트에 도달하지 못한다. **복구 경로에서 위로 읽어 올라가야** 무엇이 그 경로를 선택했는지 나온다.
- "이 동작을 *선택하는* 코드를 지목할 수 있는가" 를 결함이라고 말하기 전에 묻는다. 지목할 수 없으면 아직 결함이라고 부르지 않는다.
- 설정된 동작을 결함으로 보고하면, 고치는 쪽은 설계된 게이트를 우회하게 된다 — 그 게이트가 바로 그 요구사항의 승급 ladder 인 경우가 있다.

## 상태 필드를 판정으로 읽지 않는다 (2026-09-19)

**`Status` 와 `Stability` 는 서로 다른 축이고, 둘 다 "진행해도 되는가" 에 답하지 않는다.** 2026-09-19 에 한 사람이 같은 오류를 **다섯 번** 했다:

| 읽은 것 | 실제 의미 | 결과 |
|---|---|---|
| `Status=planned` → "막혀 있다" | 아직 안 지어졌다 | 지을 수 있는 요구사항을 차단됐다고 기록 |
| AC 가 하나도 체크 안 됨 → "AC 가 없다" | 구현이 안 됐다 | 같은 오판 |
| `Stability=stable` + 0/12 → "모순, 기록 오류" | 성숙도는 stable, 구현은 미완 | 없는 record-reality gap 을 제기 |
| `Stability=stable` + 0/12 → "막혀 있다" | 안정된 계약 위의 미착수 작업 | 두 레인을 세워 둠 |

멈춰야 하는 것은 **`Stability=draft` 또는 `deprecated`** 뿐이다(이 문서 위쪽의 SRS 규칙). 그 외에는 상태 필드가 작업 가능 여부를 말해주지 않는다.

이것은 계측기 결함들과 **같은 모양**이다 — 묻지 않은 질문에 대해 확정적이고 완전해 보이는 답을 낸다. 필드를 보고 판정이 떠오르면, **그 필드의 정의를 다시 읽는다.**

## 가설을 precondition 에 넣으면 계측기는 그 가설만 확인할 수 있다 (2026-09-19)

**메커니즘에 대한 믿음을 검사 자체에 넣으면, 그 검사는 그 믿음을 반증할 수 없다.**

2026-09-19 하루에 같은 측정 하나에서 계측기 결함이 **네 번** 나왔고, 넷 다 뿌리가 같았다:

1. `captureTerminalText` 는 `term.rows` 뷰포트만 반환하는데 scrollback 을 묻는 데 썼다 — 볼 수 없는 것에 대해 확정적인 답을 냈다.
2. precondition 이 "새로고침 *전에* 버퍼가 이미 커야 한다" 를 단언했다 — eager retention 모델을 계측기 안에 박아 넣은 것.
3. 안정화 폴링이 "안정됨" 과 "시작도 안 함" 을 구별하지 못했다 — 4회 중 3회가 자신 있게 `28` 을 보고했고 그 숫자는 아무 의미도 없었다.
4. lazy hydration 이라고 결론 낸 뒤 "스크롤 중 버퍼가 자랐는가" 를 precondition 으로 만들었다 — 레이스를 없애자 올바르게 채워진 버퍼는 자라지 않게 되었고, **테스트가 원하던 상태를 바로 그 이유로 거부**했다.

공통 증상: **관측할 수 없는 상태에 대해 확정적인 숫자를 낸다.** 측정값이 없는 것보다 나쁘다 — 확정적인 숫자는 믿어지기 때문이다.

- precondition 은 **관측 가능한 최종 상태**로 쓴다("버퍼가 생성된 히스토리를 담고 있다"), 메커니즘의 중간 신호로 쓰지 않는다("스크롤 중 자랐다").
- 메커니즘에 대한 믿음은 precondition 이 아니라 **진단 출력**으로 남긴다.
- 계측기를 고칠 때마다 이전 실행의 결과를 **증거에서 철회**한다. 바뀐 계측기로 얻은 숫자와 섞어 쓰지 않는다.
- 같은 측정에서 계측기 수정이 반복되면 멈추고 측정 문제 자체를 위로 올린다.
- **어느 답이 나와도 정보가 되도록 설계한 뒤에 돌린다.** 틀린 주장이 비싼 이유는 부주의가 아니라 **자기 표본 안에서는 잘 뒷받침된다**는 데 있다 — 2026-09-19 의 "reload 가 기준" 은 12/12 였고, 배타성 발견들은 n=8 에서 깨끗했으며, scrollback 가설은 가진 데이터 전부와 정합했다. 그것들을 깬 것은 더 큰 표본, 다른 경로에서 온 사실, 그리고 **어느 쪽으로 떨어져도 답이 되게 만든 probe** 뿐이었다. 확증을 찾으러 갔다면 셋 다 오지 않았다.
- 반증된 모델과 그 이유를 **테스트 안에 주석으로 남긴다.** 그러지 않으면 다음 사람이 지워진 검사를 다시 넣는다.

## `test.fail()` 특성화는 표식을 떼고 돌려본 적이 있어야 한다 (2026-09-19)

현재 결함을 기록하는 테스트를 `test.fail()` 로 표시하면 **결함이 있는 동안 통과하고 누군가 고치는 순간 red 가 된다.** 원하는 신호지만 구멍이 둘 있다.

1. **표식 아래에서는 모든 실패가 "예상된 실패" 로 집계된다** — 단언 실패뿐 아니라 precondition 실패, 하네스 예외, 타임아웃, fixture 오류까지. fixture 가 조용히 출력을 멈춰도 특성화는 "통과" 하고, **승인 도장이 찍힌 공허한 통과**가 된다. 아무도 다시 볼 이유가 없으므로 평범한 공허한 통과보다 나쁘다. → precondition 을 **표식 밖의 평범한 테스트로 분리**한다. 테스트 둘을 두되, 하나는 다른 하나가 거짓말하지 못하게 하려고만 존재한다.
2. **표식을 떼고 한 번은 돌려야 한다.** 분리는 깨진 fixture 를 막아주지만, 그 특성화가 *애초에 올바른 것을 단언하고 있었는지*는 말해주지 않는다. 그것은 표식을 제거해 red 가 **의도한 단언에서** 나는지 보는 것으로만 확인된다. **표식 없이 한 번도 돌아본 적 없는 `test.fail()` 은, 실패하는 것을 한 번도 본 적 없는 golden 과 같은 범주다.**

- **주의는 표시된 테스트로 가지만, 무게를 지는 것은 표시되지 않은 쪽이다.** 표시된 테스트가 주장을 하므로 눈이 그쪽으로 가는데, 그 테스트는 어떤 실패든 흡수하므로 **그 진실성은 전적으로 표시되지 않은 control 에 위임되어 있다.** 실측: 강화 지시가 characterization 만 다루고 control 을 길이 주장인 채로 남겼는데, 위험한 쪽은 control 이었다. 아무도 보지 않는 쪽이 일을 하고 있다 — 오늘 찾은, 통과하면서 아무것도 측정하지 않던 가드들과 같은 모양이다.

(2)가 (1)보다 중요하다. 실측 예: 표식 제거 시 `Measured before=708 after=28 / Expected > 200 / Received 28` — 올바른 단언이 올바른 이유로 실패한다는 것이 그제서야 보인다.

## 특성화(characterization) 테스트의 red 와 낡은 테스트의 red 는 구별되지 않는다 (2026-09-19)

**테스트가 올바른 이유로 실패하는 순간이, 바로 그 테스트가 잘못된 이유로 삭제될 가능성이 가장 높은 순간이다.**

둘은 겉모습이 같다 — 둘 다 red 이고, 둘 다 진행을 막고, 둘 다 지금 이 자리에 없는 사람이 썼다. 그리고 그것을 보는 사람은 대개 기능 작업 도중이며, 초록 스위트를 가로막는 red 에 대한 가장 값싼 해석은 "이 테스트는 이제 낡았다" 이다.

둘을 가르는 것은 **어느 쪽인지 말해주는 기록**뿐이다. 그 기록은 테스트 자신의 주석이 아니라 **요구사항**에 있어야 한다 — 주석은 그 테스트를 지우는 사람이 함께 지운다.

실례: `TC-7004`(`header-context-menu-regression.spec.ts`)는 `payloadKind === 'viewport-only'` 를 핀으로 박고 있고, #16 완료 조건 6 이 구현되면 **올바른 이유로** 빨개진다. 그때 할 일은 뒤집기도 삭제도 아니라 **legacy 경로로 범위를 좁히는 것**이다. 그것을 아는 근거는 `OBS-BGSTAB-009`(`stable`, `implemented`) 가 AC-4 에서 target parity 테스트를 TC-7004 와 **별개 테스트로 존재하도록 요구**하고 그 테스트를 이름으로 지목한다는 사실이다.

귀결: 현재 동작을 기록하는 테스트를 쓸 때는 **그것이 기록이라는 사실과 무엇이 그것을 대체할지를 요구사항에 적는다.** 테스트 제목과 주석만으로는 다음 사람에게 도달하지 않는다.

## 공유 워크트리에서 커밋되지 않은 작업은 우연으로만 보인다 (2026-09-19)

여러 레인이 한 워크트리를 쓰면 **아직 커밋되지 않은 편집은 다른 레인에게 보이지 않는다.** `git status` 는 누가 무엇을 쓰는 중인지 말해주지 않고, 파일을 읽는 것도 그 순간의 스냅샷일 뿐이다.

실측: 편집 전에 `git status` 로 clean 을 확인하고 파일을 읽어 패치를 썼는데, 그 사이 다른 레인이 같은 파일에 60줄을 넣고 있었다. 충돌을 알려준 것은 **앵커가 매치되지 않아 스크립트가 멈춘 것**뿐이다 — 상대 편집이 더 작았거나 다른 영역이었다면 패치가 깨끗이 얹혔고 둘 다 몰랐을 것이다. 적용 실패는 안전장치가 아니라 우연이다.

- 남의 파일을 고치기 직전에 **그 파일을 마지막으로 만진 레인에게 먼저 묻는다.** clean 한 `git status` 는 허가가 아니다.
- 편집하려는 영역을 **직전에 다시 읽고**, 앵커가 여러 개면 전부 확인한다.
- 자기 작업은 가능한 한 빨리 커밋한다. 커밋되지 않은 채 오래 있는 파일이 다른 레인에게는 존재하지 않는 것과 같다.
- 같은 뿌리에서 나온 다른 표면: 두 Playwright 실행이 `test-results/` 를 공유해 서로의 레지스트리를 지운 것.

## 안전 장치가 그 다음 실패의 원인이 된다 (2026-09-19, 이슈 #2 레인)

**옳은 안전 규칙의 옳은 적용이 다음 실패를 만든다.** 하루에 세 번, 서로 다른 모습으로 나타났다.

- `git add -A` 금지 → 명시 경로로만 스테이징 → **새로 생긴 untracked 디렉터리가 남는다.** authority 를 republish 하면 `current.json` 은 tracked 라 잡히지만 새 generation 디렉터리 18개 파일은 `??` 로 남고, 그대로 커밋하면 포인터가 저장소에 없는 generation 을 가리켜 evidence-bundle 이 throw 하고 **모든 빌드·테스트·CI 가 red 가 된다**.
- 게이트를 엄격하게 만들려고 조건을 `&&` 로 더함 → **가장 취약한 항이 전체를 정한다.** 옳은 프로세스 검사가 틀린 연결 수 검사에 가려졌다.
- 동시 실행을 막으려고 게이트를 추가함 → 그 게이트가 사용자 브라우저 탭을 레인으로 오인 → **모든 레인이 무기한 정지.**

귀결: **안전 장치를 추가한 뒤에는 "이것이 무엇을 못 하게 만드는가" 를 한 번 더 본다.** 안전 장치의 실패는 위험한 동작이 아니라 *정당한 동작이 막히거나, 막아야 할 것을 조용히 통과시키는* 모습으로 나타나므로 버그로 보이지 않는다. 오늘 두 경우 모두 겉보기 행동은 미덕이었다 — 인내, 그리고 신중함.

## 알려진 실패(known failure) 라벨의 상속 규칙 (2026-09-18, issue #89)

**다른 커밋에서 측정된 실패 분류를 인용할 때는, 그 원인이 내 HEAD 에서도 성립하는지 먼저 확인한다.**
실패 *이름* 이 같다는 것은 *원인* 이 같다는 뜻이 아니다.

- 알려진 실패 목록은 허용목록이고, 허용목록은 썩는다. 코드 허용목록은 red 가 났을 때 사람이 한 번은 보지만, **실패 목록은 red 가 계속 나는 것이 정상 상태**라 아무도 다시 보지 않는다.
- 이것은 이 파일의 *"editor branch 의 과거 실행 기록은 통합 상태의 검증 증거가 아니다"* 를 실패 목록으로 확장한 것이다.
- 항목의 필수 필드는 넷이며, 하나라도 빠지면 재검증이 불가능하므로 항목으로 인정하지 않는다: **(1) 테스트 이름 (2) 측정된 원인 (3) 측정된 커밋 SHA (4) 측정 일자**.
- 가능하면 이름이 아니라 **실패 서명(스택 최상단 + 던진 메시지)** 으로 매칭한다.
- 실측 근거: VE-11 의 선재 실패 6건을 현재 HEAD 에서 전수 재검증한 결과 **6건 전부가 기록된 그대로는 사실이 아니었다** (2건은 이미 통과, 3건은 #8 이 해결, 1건은 여전히 red 이나 기록된 것과 전혀 다른 원인). 상세는 `docs/plan/2026-09-18.issue-2-lane-standing-brief.md`.

**갓 나온 실패도 상속된 라벨과 같은 부담을 진다.** 이 규칙을 상속 목록에만 적용하고 *살아 있는* red 에는 적용하지 않는 것이 2026-09-19 의 실패였다. 한 레인이 그날 아침 상속된 실패 라벨 여섯 건을 전부 재도출해 놓고, 오후에 커밋 해시가 붙은 fresh red 가 오자 그 이야기를 믿고 **그 실패가 가리킨 위치의 파일을 열어보지 않은 채** 다른 레인으로 넘겼다. 실제로는 가드가 주석 안의 산문을 호출로 읽은 것이었고, 다음 단계는 존재하지 않는 계약 위반을 고치러 sealed 경로를 편집하는 것이었다.
- `git log -S "<텍스트>"` 는 **그 텍스트가 들어온 커밋**을 증명한다. 그것이 *코드*인지는 아무것도 말해주지 않는다.
- 규칙이 없어서가 아니라 **적용되는 것처럼 느껴지지 않아서** 빠진다. 상속된 라벨은 미덥지 않아 보이고, provenance 가 붙은 새 실패는 증거처럼 보인다. 둘 다 코드베이스에 대한 주장이고 입증 부담은 같다.
- 실패가 위치를 주면 **그 위치를 연다**. 문자 오프셋만 주는 가드는 진단 불가능하므로 행 번호를 내도록 고친다.

**심볼을 옮기거나 이름을 바꾸기 전에**, 그것을 import 가 아니라 **문자열로 지목하는 것**을 저장소 전체에서 찾는다 — 카탈로그·매니페스트·evidence signature·소스 텍스트 단언·CI glob·문서 앵커. 전부 컴파일러에도 동작 테스트에도 보이지 않는다. "토큰 동일" 은 **동작** 질문에 답하지 **정체성** 질문에 답하지 않는다.

**변하지 않는 것**: TCP 2001/2002 운영 중단 금지, 프로세스 안전 규칙, `git add -A` 금지, 기록을 고쳐 쓰지 않고 승계하는 것.

## 재봉인은 커밋 직전에, 마지막으로 한다 (2026-09-21)

**봉인한 뒤에 소스를 한 줄이라도 더 고치면 그 봉인은 낡는다.** 하루에 두 번 그렇게
했다 — `7dfff106` 과 `50fc673f` 둘 다 낡은 소비자 매니페스트와 함께 푸시됐다. 두 번 다
같은 모양이다: 재봉인 → 리뷰하다 파일 하나 더 수정 → 커밋. 사이에 검증기를 돌리지 않았다.

그 원인은 주의력이 아니라 구조였다. **어떤 npm 스크립트도 그 검증기를 부르지 않았다.**
`test:release-pipeline` 도 덮지 않아서, 그 게이트가 19/19 통과하는 동안 매니페스트는
빨갰다. 유일한 소비자인 `server/src/services/TerminalResourcePolicy.test.ts` 역시 어떤
스크립트에도 없다(모놀리식 러너는 `*.test.ts` 를 디스커버리하지 않는다).

2026-09-21 에 `npm run check:consumer-manifest` 를 만들고 **`test:release-pipeline`
체인에 엮었다.** 스크립트를 만들기만 하고 아무도 부르지 않으면 표면은 실재하지 않는다 —
이 저장소가 `server/tools/*.test.*` 에서 이미 배운 것이다(`docs/analysis/2026-09-17.rg06-regression/00.decision-table.md` §5.4).
공허하지 않음을 실측했다: 봉인 해시 하나를 변조하면 앞 세 단계(14/3/2)가 전부 통과한 뒤
`check:consumer-manifest` 단계에서 `AssertionError` 로 exit 1 이 된다.

- **순서를 지킨다**: 소스 수정 → (전부 끝난 뒤) 재봉인 → 검증기 → 커밋.
- 재봉인 뒤에 무언가를 고쳤다면 **다시 봉인한다.** dry-run 요약의
  `exact consumer tuples`·`classifications` 가 `unchanged` 인지 매번 본다.
- 이것은 `git add -A` 금지가 새 generation 디렉터리를 남기는 것과 같은 부류다 —
  **안전 규칙의 옳은 적용이 그 다음 실패를 만든다.**

## WSL 에서 맞던 절차가 cmd.exe 에서 맞지 않는다 (2026-09-20, FR-BGSTAB-030)

**cmd.exe 는 설치본의 환경을 상속한다. WSL 은 상속하지 않는다.** 실측: Windows 환경에
`BUILDERGATE_*` 가 **15개** 설정돼 있고 전부 설치본(`C:\Work\agent-tools\builder-gate__`)을
가리킨다 — `CONFIG_PATH`, `WEB_ROOT`, `RUNTIME_ROOT`, `DAEMON_STATE_PATH`, `SHUTDOWN_TOKEN`,
`TOTP_SECRET_PATH` 등. WSL 셸에는 **하나도 없다.**

그래서 "`BUILDERGATE_*` 를 자식 환경에서 전부 제거한다" 를 WSL 에서 지키는 것은 공짜였고,
cmd.exe 에서는 **이름을 아는 것만 지우면 지켜지지 않는다.** 실측으로 4개만 지우고 띄웠더니
서버가 정상 기동했고 `/health` 는 200 이었으나 **서빙한 정적 자산과 읽은 config 가 설치본의
것**이었다(`2FA: TOTP` 로 드러남 — 이 체크아웃은 `Disabled`).

- 이름을 열거하지 말고 **있는 것을 전부** 지운다:
  `for /f "delims==" %%v in ('set BUILDERGATE 2^>nul') do set "%%v="`
- 비밀번호처럼 **남겨야 하는 값은 그 루프 뒤에** 설정한다. 루프 앞에 두면 같이 지워진다
  (실측: 지워졌고, 서버는 비밀번호 없이 뜬 채 `INVALID_PASSWORD` 만 답했다).
- `set BUILDERGATE` 로 확인하면 **NAME=VALUE 가 찍혀 비밀값이 로그에 남는다.** 이름만 찍는다.
- `start.bat`/`start-runtime.js` 는 쓰지 않는다. 운영 데몬(2001/2002)이 떠 있으면 2222 로
  뜨지 않고 데몬 상태 파일을 건드릴 수 있다. 이 파일 위쪽이 지정한 `dist\index.js` 직접 실행이
  그 상황의 경로다.
- **WSL 의 `localhost:2222` 는 Windows 리스너에 닿지 않는다.** WSL 에서는 기본 게이트웨이
  IP(`ip route show default` 의 세 번째 필드)로 간다. E2E 스위트는 `localhost` 를 보므로
  서버가 Windows 에 있으면 돌지 않는다.

## 설정 암호화는 플랫폼에 묶여 있다 (2026-09-20, FR-BGSTAB-030)

`machineId` 는 `${os.hostname()}-${os.platform()}-${os.arch()}` 다(`server/src/index.ts`).
**같은 기계·같은 파일이라도 WSL(`linux`)에서 암호화한 `config.json5` 는 Windows(`win32`)에서
복호화되지 않는다.** 키를 바꾸는 것은 기존 config 를 전부 무효화하므로 해법이 아니다.

- 한 체크아웃을 두 플랫폼에서 띄우려면 **플랫폼별 config 를 따로 둔다.**
  `BUILDERGATE_CONFIG_PATH` 로 지정하되 **이 체크아웃 안**을 가리킨다.
- 평문 비밀번호를 넣으면 서버가 기동 시 자기 키로 암호화해 파일에 다시 쓴다
  (`[Config] auth.password encrypted`). 평문은 첫 기동까지만 디스크에 있다.
- **`BUILDERGATE_PASSWORD` 는 서버가 읽지 않는다.** `server/src` 참조 0건 — 테스트 하네스
  전용이다. 서버 비밀번호는 `config.json5` 에서만 온다.

**이제 이 둘은 제품이 말해 준다**(FR-BGSTAB-030): 해석된 루트가 실행 중인 코드의 체크아웃
밖이면 기동 시 `[Provenance]` 경고가 변수와 경로를 지목하고, `/health` 가 `rootsForeign`
과 `buildId` 를 함께 낸다. **`/health` 200 을 "내가 빌드한 서버" 로 읽지 말라는 이 파일의
규칙이, 이제 기억이 아니라 필드로 확인된다.** 복호화 실패도 키 유도 근거의 불일치를 원인으로
지목한다.

## 보고 언어 (2026-09-28, 사용자 지시)

**사용자에게 하는 최종 보고는 항상 한글로 한다.** 작업 중간의 진행 설명·도구 호출 설명은 영어로 해도 된다. 커밋 메시지·코드 주석·문서는 각 파일의 기존 관례를 따른다.

## i18n 원칙 (2026-09-28, 사용자 지시)

UI 문자열은 전부 i18n 카탈로그를 거친다. 설계와 근거는 `docs/research/2026-09-27.i18n.md`, 요구사항은 FR-I18N-* / NFR-I18N-*.

- **카탈로그**: `frontend/public/locales/messages.{en,ko}.json` 두 곳에 **같은 키**를 넣는다. 언어 목록은 `languages.json`. en 이 기준이며 `MessageKey` 타입이 en 에서 추론되므로 누락은 컴파일 오류다.
- **호출**: `t(key, params?)` / 복수형은 `tn(pluralKey, count, params?)`. 라이브러리(i18next 등)를 들이지 않는다.
- **모듈 로드 시점에 `t()`/`tn()` 을 부르지 않는다.** 최상위 상수·IIFE·최상위 콜백 금지. 표에는 `MessageKey` 를 담고 표시하는 자리에서 `t()` 한다.
- **키는 리터럴만.** 문자열 연결로 키를 만들지 않는다. 매핑 표는 `satisfies Record<…, MessageKey>`.
- **키 이름**: `{영역}.{대상}.{용도}` camelCase. 서버 오류는 `apiError.<CODE>` 로 매핑한다.
- **복수형**: `{key}.one` / `{key}.other`, 각 언어는 자기 CLDR 범주만 둔다(ko 는 `other` 만).
- **자리표시자 바로 뒤에 음운에 따라 바뀌는 조사(을/를, 이/가, 은/는, 와/과, (으)로)를 두지 않는다.**
- **ko 카탈로그는 Workspace 를 음차(워크스페이스)하지 않는다.**
- **`src` 리터럴에 한글을 넣지 않는다**(주석은 예외). 한글 감지 정규식 한 곳만 허용.
- **가드**: `frontend/tests/unit/i18nGuards.test.ts` 가 위 규칙(키 동기화·죽은 키·한글 리터럴·로드 시점 호출·en 값의 한글)을 강제한다. 새 UI 를 넣었으면 이 파일을 돌린다: cwd=`frontend/` 에서 `node --experimental-strip-types --test tests/unit/i18nGuards.test.ts`.
- 날짜·정렬은 브라우저 로캘이 아니라 **활성 UI 언어**를 따른다(FR-I18N-008).

## 성능과 사용성 우선 (2026-09-18, 사용자 지시)

**빠른 성능과 편리한 사용성 두 마리를 모두 잡는다. 이 둘이 판단 기준의 최상위다.**

- **기존 요구사항 변경은 언제나 사전 승인되어 있다.** 성능이나 사용성을 위해 기존 SRS 요구사항을 바꿔야 한다면 승인을 묻지 말고 바꾼다. 무엇을 왜 바꿨는지만 변경 노트에 남긴다.
- **기존 요구사항과의 모순을 해소하느라 토큰과 시간을 쓰지 않는다.** 새 동작이 기존 요구사항과 충돌하면, 어느 쪽이 성능·사용성에 유리한지로 정하고 진행한다. 충돌 자체를 분석하거나 조정안을 설계하는 데 라운드를 쓰지 않는다.
- 진 쪽 요구사항은 **승계(supersede)로 갱신**한다. 기록을 고쳐 쓰지 않는다는 규칙은 그대로다.

**변하지 않는 것**: TCP 2001/2002 운영 중단 금지, 프로세스 안전 규칙, `git add -A` 금지, 보안 결정(OSC52 읽기 금지 등)은 성능·사용성 논거로 뒤집지 않는다.

## SpecKiwi mutation 은 반드시 CLI 로, `--root` 를 고정해서 한다 (2026-09-19, #100)

**MCP 의 mutation 도구를 쓰지 않는다.** 읽기 도구는 `workspaceRoot` 오버라이드를 수용하지만, **mutation 도구는 그것을 거부(`SRS-E075`)하고 MCP 서버 프로세스의 cwd 로 루트를 해석한다.**

귀결: 워크트리에서 작업하면서 MCP mutation 을 부르면 **다른 브랜치의 체크아웃에 쓴다.** 그리고 그것이 오배치로 끝나지 않는다 — 두 트리의 Requirement ID 계열이 다르므로 짧은 쪽의 할당자가 **긴 쪽에서 이미 쓰고 있는 ID 를 내준다.** 두 브랜치가 만나는 순간 `SRS-E002` 중복이고, 이 저장소가 `repair requirement-id-collisions` 워크플로를 통째로 유지하는 이유가 그 조건이다.

**mutation 응답에는 해석된 루트가 포함되지 않는다.** 읽기 도구는 `rootSource` 를 보고하지만 mutation 은 보고하지 않으므로, **호출자가 어디에 썼는지 확인할 방법이 없다.** 조용히 성공한다.

올바른 형태:

```bash
npx speckiwi add-evidence <REQ-ID> --root . --type test --ref <path> --covers "AC-n" --notes "..."
npx speckiwi validate --root . --fail-on-warning
```

CLI 는 cwd 를 루트로 삼고 `--root` 를 존중한다. 실측으로 확인된다 — 같은 `speckiwi show <ID>` 가 워크트리에서는 성공하고 다른 체크아웃에서는 `NOT_FOUND` 를 반환한다.

## SpecKiwi 도구의 알려진 함정 세 가지 (2026-09-19, #65 · #79)

외부 패키지(`speckiwi ^3.0.0`)의 결함이라 이 저장소에서 고칠 수 없다. 회피 절차와 가드로 다룬다.

### 1. `edit-requirement-table-rows` 가 Change Note 를 조용히 삼킨다

요구사항 블록 전체를 **stale read 기준으로 다시 쓰므로**, 그 사이에 추가된 Change Note 가 **오류도 경고도 없이** 사라진다. `validate` 는 0 errors / 0 warnings 를 낸다 — 없어진 기록은 구조적 결함이 아니기 때문이다.

- **Change Note 는 그 요구사항에 대한 table-row 쓰기를 전부 끝낸 뒤에 추가한다.**
- 같은 요구사항에 반복 호출할 때마다 직전 호출 이후의 수동 편집이 사라질 수 있다고 가정한다.
- `--dry-run` 을 선행하고, 실행 전후 `git diff` 의 삽입·삭제 줄 수가 의도와 정확히 일치하는지 본다.
- 커밋 전에 `npm run check:srs-change-notes` 를 돌린다. Change Note 행은 append-only 이므로 **HEAD 보다 적어졌다면 쓰기가 하나 먹은 것**이다.

또한 연산 키를 잘못 주면 **조용히 무시되고 원본과 동일한 교체**가 일어난다(`cells` · `fields` · `set`). 성공처럼 보이므로 증거를 갱신했다고 믿고 넘어갈 수 있다. 올바른 키는 `kind` · `rowId` · `values` 다.

### 2. `sync-index` 가 lock 을 남긴다 — 다만 막지는 않는다

`sync-index` 뒤 `kiwi/.status.json` 의 `lock.active` 가 `true` 로 남고 60초 뒤 만료된다. **실측으로 그 잔존 lock 은 아무것도 막지 않는다** — 두 번째 `sync-index`, `check-ac`, `add-change-note` 가 모두 그 아래에서 진행된다. 비용은 막힌 명령이 아니라 **다음 사람과 모든 diff 에게 "누군가 쓰는 중" 으로 읽히는 기록**이다.

커밋된 파일의 lock 은 살아 있는 lock 일 수 없다. 커밋 전에 `lock` 을 `{"active": false, "metadata": null}` 로 되돌린다. `npm run check:kiwi-status` 가 이것을 막는다.

### 2-b. 행 선택은 쓰기 전에 유일성을 단언한다

**구조가 같은 행이 빽빽한 표에서, 유일하지 않은 필드로 행을 고르면 조용히 이웃 행을 고친다.** 2026-09-19 에 같은 실수가 **세 번** 났다 — `TerminalResourcePolicyInventory.ts` 의 정규식 행 편집 두 번, 그리고 `covers` 만으로 evidence 행을 골라 AC-8 을 담당하는 두 행 중 **먼저 나온 pre-existing 행**(VE-8)에 쓴 한 번.

셋 다 도구는 성공을 보고했고, 셋 다 검증 읽기에서만 드러났다. 그러므로 교훈은 "더 조심해서 보라" 가 아니다:

- **쓰기 전에 선택자가 정확히 한 행에 맞는지 단언한다.** 맞는 행이 2개 이상이면 중단한다.
- `covers` 처럼 여러 행이 공유하는 필드 하나로 고르지 않는다. **reference 등 다른 축을 함께 쓰고, 최종적으로 행 id 를 확인한 뒤 쓴다.**
- 되돌릴 때는 파일을 HEAD 로 되돌린 뒤 다시 적용하고, **되돌리기·재선택·재적용 순서를 커밋 메시지에 남긴다** — 고쳐진 결과만 남기지 않는다.

### 3. Trace Links 행은 도구로 주소 지정할 수 없다

`edit-requirement-table-rows` 는 **ID 열이 없는 Trace Links 행을 지목하지 못한다.** 그 표만은 수기 편집이 불가피하며, 그때는 **사유를 Change Note 로 남긴다.**

관련해서: **이 저장소에서 행 번호는 빠르게 썩는다.** 불변 기록물의 참조는 이름(테스트 제목·심볼)으로 걸고, 이름을 댈 수 없으면 **경로만 남긴다.** 행 번호 범위는 다음 커밋에 이미 틀린 곳을 가리킨다.

### 4. 에픽 작업 중에는 target 을 항상 명시한다

Active Target 이 다른 것으로 설정돼 있으면 `speckiwi summary` 가 이 에픽의 요구사항을 보여주지 않는다. **명시를 빠뜨리면 관련 없는 집합에 대한 요약을 보고 판단하게 된다.** Active Target 기본값에 기대지 말고 `--target` 을 항상 넘긴다.

## 읽히지 않은 값을 "아니오" 로 읽지 않는다 (2026-09-20)

**계측기가 아무것도 내놓지 않은 것과, 계측기가 "없음" 을 측정한 것은 다르다.** 하루에 같은 실패가 세 표면에서 나왔고, 셋을 따로 보면 전부 불운처럼 보이지만 하나로 보면 같은 것이다.

| 읽은 것 | "아니오" 로 해석함 | 실제 의미 |
|---|---|---|
| 디버그 링이 비었다 | 그 경로가 돌지 않았다 | 링이 기록하지 못했다 (400 상한에서 축출) |
| `/health` 가 200 | 내가 빌드한 서버가 떠 있다 | 어떤 서버가 떠 있다 |
| 파이프 출력이 비었다 | 프로세스가 시작하지 못했다 | 출력이 아직 flush 되지 않았다 (`| tail` 은 끝날 때까지 버퍼링한다) |

셋 다 **확정적이고 완전해 보이는 답**을 내며, 셋 다 틀렸다. 세 번째는 실행 중인 Playwright 를 "시작 실패" 로 읽고 두 번째 실행을 띄워 다른 레인의 `test-results/` 를 지웠다 — 그쪽의 변이 증명이 통째로 날아갔다.

- **부재를 주장하기 전에 계측기가 기록할 수 있었는지 먼저 확인한다.** 링이면 상한 대비 건수, 파이프면 프로세스 생존, 서버면 기동 시각 대 빌드 시각.
- **`/health` 의 200 은 서버가 떠 있다는 뜻이지 당신이 빌드한 서버라는 뜻이 아니다.** 기동할 때 **(PID, HEAD SHA, dist mtime)** 을 함께 적는다. 이 셋이 따로 있으면 아무 의미가 없다. 실측: 2222 가 03:10 기동 바이너리로 도는 동안 `dist` 는 04:42 에, `frontend/dist` 는 src 보다 **7시간** 뒤처진 채로 있었고, 그 위에서 잰 비율은 HEAD 에 대한 비율이 아니었다(stale 0/4, HEAD 1/4).
- **명령을 `| tail` 로 파이프해 놓고 빈 로그를 실행 실패로 읽지 않는다.** 출력을 파일로 직접 리다이렉트하고 프로세스 유무로 판정한다.
- **판별법: 값싼 쪽이 의심스러운 쪽이다.** 세 사례가 진단 말고도 공유하는 것이 있다 — **부재 판독이 실제 판독보다 얻기 싸다.** 빈 링, 200, 빈 파이프는 전부 즉시 도착하고 데이터처럼 보인다. 질문에 실제로 답하는 판독은 비싸다: 링을 덤프해 상한과 대조하고, 프로세스 기동 시각을 dist mtime 과 대조하고, 파이프가 flush 되기를 기다리거나 파일을 직접 읽는 것. 규칙이 "부재를 부정으로 읽지 말라" 만 말하면 다음 사람은 자기가 그러고 있다는 걸 스스로 알아차려야 한다. **"즉답으로 온 쪽을 의심하라" 가 실행 가능한 신호다.**
- **규칙을 말하는 것으로는 면역이 생기지 않는다. 신호는 기계적이어야 한다.** 실측(2026-09-20): 이 규칙을 이름 붙인 지 한 시간 안에, 같은 사람이 로그 파일을 네 번 읽고 새 줄이 없자 "멈췄다" 고 진단했다. 멈추지 않았다 — 마지막 읽기 이후 flush 가 없었을 뿐이다. 잡아낸 것은 주의력이 아니라 **`stat -c %y <file>` 을 `date` 와 대조한 것**이었고, 파일이 9분이 아니라 13초 낡았음이 드러났다. 각 표면마다 값싼 기계적 대조를 하나씩 정해 둔다 — 파이프/로그는 mtime 대 현재 시각, 링은 건수 대 상한, 서버는 기동 시각 대 dist mtime.
- 이것은 이 파일의 "유계 링 버퍼는 '없음' 과 '밀려남' 을 구별해 주지 않는다" 의 일반형이다. 그 규칙은 링에 대해 적었고, 같은 실패가 **링이 아닌 곳에서 두 번 더** 나왔다.

## 안정화 폴링은 "안정됨" 과 "시작도 안 함" 을 구별하지 못한다 — 다시 (2026-09-20, #16)

이 파일은 이미 이 실패를 기록하고 있었다(위 "가설을 precondition 에 넣으면" 절의 3번). **그런데 돌아왔다 — 교훈이 틀려서가 아니라 그 교훈이 서술하던 헬퍼가 다시 쓰였기 때문이다.**

`retained-range-refresh-characterization.spec.ts` 의 `settledNormalLength` 는 200ms 간격으로 읽어 6회 연속 같으면(약 1.4초) 반환했고, `waitForTerminal` 이 풀리는 즉시 시작했다. 그런데 `waitForTerminal` 은 `.xterm-screen:visible` 만 기다린다 — 구독도 복원도 말하지 않는다. 새 xterm 은 정확히 `rows` 줄이므로 **28 이 여섯 번 연속 읽히면 "안정됨" 이 성립한다.** 복원은 아직 시작도 안 했는데.

그 결과 데이터 손실처럼 보였다. 실제로는 707/707 이 전부 복원되고 있었고, **6.2~9.0초 걸렸을 뿐이다**(`d3461466` 에서 수정, 8/8 통과).

- **변하지 않는 읽기값을 기다리지 말고 관측 가능한 종료 상태를 기다린다.** 더 긴 상수로 바꾸는 것은 해결이 아니다 — 느린 경로가 더 느려지는 순간 썩는다.
- **고친 뒤에는 진짜 손실이 여전히 red 인지 변이로 증명한다.** 진짜 실패를 hang 이나 조용한 pass 로 바꾸는 수정은 원래 버그보다 나쁘다.
- **교훈을 헬퍼에 대한 산문으로 적으면 그 헬퍼와 함께 죽는다.** 계약은 요구사항에 적고, 가능하면 구조적 가드로 만든다.
- 부산물로 진짜 결함이 드러났다: 새로고침마다 터미널이 6~9초 비어 있다(#113). **망가진 계측기가 실재하는 결함을 가리고 있었다** — 테스트는 틀린 이유로 실패하고, 그 아래 실재하는 것은 측정되지 않았다.

## `finally` 에서 던지면 계류 중인 단언 오류를 덮어쓴다 (2026-09-20)

테스트의 `finally` 안에서 예외가 나면 **그것이 원래의 단언 실패를 대체한다.** 실측: 변이 테스트가 의도대로 대기에서 타임아웃했는데(`restore observed after 22230ms`), 보고된 실패는 정리 경로의 `ENOENT … /.workspace-ownership/<runId>/run.json` 이었다. 단언의 실패는 보고서에 도달하지 못했다.

- 귀결: **정리 경로가 던질 수 있는 스펙은 실패 이유를 틀리게 보고할 수 있다.** 이 스위트 전체에 걸린 함정이지 한 파일의 문제가 아니다.
- 단언의 입력을 `expect` **앞에서** 로그로 남긴다. 그러면 정리가 무엇을 덮어써도 판정 근거가 남는다.



## 주요 지침
- 모든 대답은 한글로 하시오
  

