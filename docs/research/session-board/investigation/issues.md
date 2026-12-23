# Issue texts — 2026-12-22.BuilderGate.session-board

Read with gh issue view on 2026-12-22.

## #417 세션 관리 DB: 세션별 프로젝트·작업 디렉터리·진행 상태를 사용자와 MCP 로 지정하고 세션 보드로 보기 (workspaces.json 과 별개)

## 요청 (2026-12-10 사용자)

> 지금 다양한 세션들 어떤 프로젝트에 할당 되었는지, 또 어떤 디렉토리에서 작업중인지 진행상태나 등등을 사용자 지정 혹은 mcp 로 지정하고 싶은데요, 2002 번 서버에 세션이 50개 가까이 떠있던적이 많았습니다. 이것을 DB 로 관리하도록 할 수 있을까요?

> server/data/workspaces.json 는 유지합니다. 이것은 세션 복구를 위한 중요한 데이터입니다. db 에 저장하지 않습니다. db 에 새로 만드는 이 파일과 별개로 가져가시오.

## 확정된 원칙

- **`workspaces.json` 은 그대로 유지한다.** 세션 복구를 위한 데이터이므로 DB 로 옮기지 않고, 그 내용을 DB 에 복사하지도 않는다.
- **세션 관리 정보는 새 DB 파일(가칭 `sessions.db`, node:sqlite)에 따로 둔다.** 대상은 프로젝트 할당, 작업 디렉터리, 진행 상태, 메모, 작업 링크, 변경 이력이다. 이 DB 는 `sessionKey` 로 세션을 가리키기만 한다.
- **DB 가 깨지거나 node:sqlite 를 쓸 수 없으면 세션 보드 기능만 꺼진다.** 터미널과 세션 복구에는 영향이 없다.

## 1차 조사 요약 (2026-12-10)

**현재 상태**
- 세션 정보는 탭 레코드(`workspaces.json`)에 있다.
- 프로젝트 개념이 없다.
- 사람이 정하는 진행 상태가 없다. 에이전트 실행 상태 7종과 자유문 한 줄뿐이다.
- 작업 디렉터리는 자동 감지로만 정해진다.
- MCP 목록에 cwd·Workspace 이름·상태 설명이 빠져 있고, 필터도 없다.
- 탭을 닫으면 그 세션의 정보가 기록 없이 사라진다.

**권장안**
- 새 DB 에 테이블 세 개를 둔다: `projects`, `session_assignments`, 변경 이력.
- 쓰는 쪽의 우선순위는 사용자 > 에이전트 > 자동 감지(git 저장소)이다.
- MCP 도구: `project.*`, `session.assign`, `session.set_progress`, `session.board`(가칭)
- 화면: 사이드 도크에 「세션 보드」를 둔다.
- 닫힌 세션의 기록은 보관한다.
- 스냅샷 복원으로 새 `sessionKey` 가 생길 때 할당 정보를 넘겨받는 연결이 필요하다.

후속 연구 결과는 이 이슈에 이어서 적는다.


### comment ice3x2 2026-12-10T03:38:53Z

추가 요구 (2026-12-10 사용자): "각 세션에 역할을 사용자가 텍스트로 지정할 수 있도록 합니다. 이것도 DB에 저장하면 더 좋고요."

- 세션 메타 DB 에 사용자가 정하는 자유 텍스트 역할 컬럼(가칭 `role_label`)을 둔다. 예: 프런트 리뷰어, DB 마이그레이션 담당.
- 리드·코디네이터 역할(memory.db `role_registry`)과는 별개다. 리드·코디네이터는 시스템 동작에 쓰이는 고정 역할이다.
- 에이전트가 이 값을 바꿀 수 있는지는 결정 항목으로 둔다. 권장은 사용자가 정한 값을 에이전트가 덮어쓰지 못하게 하는 것이다.

### comment ice3x2 2026-12-10T03:39:32Z

추가 요구 (2026-12-10 사용자): "이것에 대한 UX 도 메모리 도구창에 탭으로 관리 할 수 있도록 했으면 좋겠네요. 물론 리드나 코디네이터 세션이 mcp 로 지정하도록 하는 것도 좋습니다."

- 세션 역할·프로젝트·진행 상태를 관리하는 화면을 #411 기억 뷰어 창의 탭(예: 「세션」)으로 둔다.
- 리드·코디네이터 세션이 MCP 로 다른 세션의 값을 지정할 수 있게 한다. 리드는 모든 세션, 코디네이터는 자기 Workspace 의 세션을 지정한다(초안).

### comment ice3x2 2026-12-10T03:55:21Z

확정된 방향 (2026-12-10 사용자)

> 팀장 세션이 새로운 세션을 만들 때 이곳에 프로젝트와 역할과 목표를 부여하는 것은?
> 그리고, 각 프로젝트 세션은 이곳에 자신의 진행상태와 (enum 으로 관리 되었으면 좋겠다) 이 기록되는거지. 경로는 자동으로 올라가는거야.

**누가 무엇을 쓰나**

| 값 | 쓰는 쪽 | 방법 |
|---|---|---|
| 프로젝트 · 담당(역할 텍스트) · 목표 | 팀장(리드·코디네이터) 세션 | `session.open_agent`(와 터미널 생성 도구)의 선택 인자 `project` · `duty` · `goal`. 사용자는 화면에서 언제든 고칠 수 있음 |
| 진행 상태 | 각 프로젝트 세션 자신 | `session.set_progress`. 값은 **enum** 이고, 보고 시각을 함께 남김 |
| 작업 경로(cwd) | 자동 | 셸 통합이 감지한 cwd. 사람이나 에이전트가 입력하지 않음 |

**규칙**
- 하위 세션은 팀장이 정한 담당과 목표를 바꾸지 못한다. 바꿀 수 있는 쪽은 사용자와 팀장이다.
- 하위 세션의 `session.whoami` 는 자기 프로젝트, 담당, 목표, 팀장, 진행 상태를 함께 돌려준다. 컨텍스트가 압축된 뒤에도 자기 임무를 되찾을 수 있다.
- 팀장의 `session.board` 는 맡긴 세션들의 목표와 진행 상태를 한 번에 돌려준다. `terminal.read` 로 화면을 하나씩 읽지 않아도 된다.
- 화면에서는 보고 시각을 함께 보여 주고(예: 「진행 중 · 2시간 전」), 오래된 보고는 흐리게 표시해 낡은 값이 현황처럼 보이지 않게 한다.
- `session_meta` 에 `goal` 컬럼을 추가한다(목표, 500자 이내).

**진행 상태 enum (초안, 확정 전)**
- 값: 미보고(null) · `in_progress` · `blocked`(사유 필수) · `review` · `done`
- 에이전트 실행 상태(`agentStatus`: busy·waiting_input 등)와는 별개다.


### comment ice3x2 2026-12-10T04:15:29Z

후속 분석 (2026-12-10): 리드·코디네이터가 하위 세션의 답장을 추적하지 못하고 컨텍스트가 답장으로 가득 차는 문제

> 사용자: 이 기능을 만드는 원인은 리드세션이나 팀장(코디네이터) 세션이 너무 많은 일들 처리하고 있어서 대답이 계속 들어오는데 이것을 추적을 못 하고 있는 경우가 있어보여요. 대답만 들어오고 이것만 읽다가 컨텍스트가 가득찹니다.

**원인 (코드 확인)**
- `message.send` 와 `reply_to_leader` 의 `prompt` 에는 길이 제한이 없다(`McpToolService.ts:369-391`).
- 입력 정책이 늘 통과한다(`index.ts` 의 `evaluateInputPolicy: () => ({ ok: true })`). 그래서 리드가 바빠도 보류하지 않고, 원문 전체를 곧바로 리드 터미널에 입력한다.
- 서버에는 해시와 24자 미리보기만 남는다. 보고를 나중에 다시 꺼낼 곳이 없다.
- 같은 서버 안의 다른 경로는 보호 장치가 있다. 결정 결과는 리드가 바쁘면 보류하고 DB 에 남긴다. 메신저는 2,000자에서 자르고 전문은 따로 읽게 한다. MCP 메시지만 이런 장치가 없다.

**판단**
- 세션 보드·진행 상태·`whoami` 는 "누가 어떤 상태인가" 는 풀어 준다.
- 그러나 원문이 쏟아지고 보고마다 작업에 끼어드는 문제, 그리고 압축 뒤 어떤 보고를 처리했는지 잊는 문제는 풀지 못한다. 보드만으로는 부족하다.

**1단계 범위 변경 권고**
1. **보고함:** `session_reports` 표와 `session.inbox` 도구를 둔다. 리드에게 가는 긴 메시지(예: 800자 초과)는 서버가 자동으로 보고함에 저장한다. 리드 터미널에는 앞부분과 보고 ID 만 입력한다. FR-MCP-011 을 승계로 갱신해야 한다.
2. **보고 형식:** `set_progress` 를 `{state, summary, detail?}` 로 바꿔, 리드에게 보고하는 한 가지 길로 삼는다.
3. **알림 묶기:** 리드가 바쁜 동안 온 알림은 한 줄로 묶는다. `blocked` 는 묶지 않는다.
4. **읽음·처리함 표시:** #413 과 같은 모양으로 둔다. 압축 뒤에는 안 읽은 보고 목록만 보면 된다.
5. **첫 지시:** `open_agent` 의 `goal` 을 하위 세션의 첫 지시로 입력한다.
6. **실측:** 리드에게 들어간 입력의 건수와 길이를 기록해 효과를 잰다.

**추정 효과:** 하위 세션 10개, 시간당 보고 40건을 가정하면 리드 컨텍스트 사용량이 약 87k → 25k 토큰/시간으로 줄어든다. 측정이 아니라 가정에 기댄 추정이다.

**2단계로 미룸:** 압축 직후 Claude Code hook 으로 임무와 안 읽은 보고를 넣는 방법.

**상세:** 로컬 문서 `docs/research/2026-12-10.session-board/04.agent-usability.md` (추적하지 않는 폴더)


### comment ice3x2 2026-12-10T04:21:37Z

마일스톤 「세션 관리와 리드 보고함」을 만들고, 하위 이슈 10개로 나눴다 (2026-12-10).

**1단계: 리드의 컨텍스트 문제 해결 (서버 자동 처리 중심)**
- [ ] #418 sessions.db 기반: 세션 메타(프로젝트·담당·목표·진행 상태)와 복원 계승
- [ ] #419 리드 보고함: 긴 메시지 자동 보관, 한 줄 알림, session.inbox, 읽음·처리함 표시
- [ ] #420 리드가 작업 중일 때 받은 알림 묶기 (막힘은 즉시)
- [ ] #421 MCP 도구: 생성할 때 프로젝트·담당·목표 지정, set_progress 보고 형식, whoami·assign·board
- [ ] #422 에이전트 안내: 서버 안내문, 도구 설명, 응답에 넣는 다음 행동 문구
- [ ] #423 Claude Code hook: 압축 직후 임무와 안 읽은 보고를 컨텍스트에 넣기 (설정으로 켜고 끔)
- [ ] #424 실측: 리드·코디네이터에게 들어간 입력의 건수와 길이

**2단계: 화면과 자동 감지**
- [ ] #425 세션 보드 사이드 도크 패널
- [ ] #426 「에이전트 기억」 창의 「세션」 탭 (#411 에 얹음)
- [ ] #427 git 저장소로 프로젝트 자동 감지와 프로젝트 병합

**추천 착수 순서:** #418 → #419·#421 → #420·#422 → #424 → #423, 그다음 2단계.

**관련 이슈:** #411(기억 뷰어 창), #413(결정 반영 표시. 보고함의 읽음·처리함과 같은 방식이라 함께 설계한다)


### comment ice3x2 2026-12-10T05:14:19Z

**세션 관리 DB 컬럼과 도구 정리 (HTML)**
- 파일: https://github.com/Snoworca/BuilderGate/blob/main/docs/design/2026-12-10.session-board-db-and-tools.html

하위 이슈 #418~#427 의 설계 근거 문서다.

## #418 [세션 관리 1] sessions.db 기반: 세션 메타(프로젝트·담당·목표·진행 상태)와 복원 계승

## 범위 (1단계)
- `sessions.db` 를 서버 데이터 폴더에 만든다. WAL, `synchronous=NORMAL`, `user_version` 으로 스키마를 관리한다. 열지 못하면 기능만 끈다.
- 테이블:
  - `projects`: 이름, 대표 루트, git 공통 디렉터리 키
  - `session_meta`: sessionKey 마다 한 행
    - 프로젝트, 담당 `duty_label`(1~40자), 목표 `goal`(500자)
    - 진행 상태 enum(`in_progress` / `blocked` / `review` / `done`, 미보고는 null)과 요약, 보고 시각 `progress_reported_at`
    - 필드별 `*_source`(user / supervisor / self / system), `tab_id`(복원 계승 단서), `closed_at`
  - `board_history`: 변경 이력
  - `session_key_lineage`: 복원 뒤 이전 키와 새 키 연결
- 쓰기 우선순위: 사용자 > 리드·코디네이터 > 그 세션 > 자동. 담당과 목표는 하위 세션이 바꾸지 못한다.
- 수명:
  - 탭이 닫히면 행을 지우지 않고 `closed_at` 을 기록한다. 90일 또는 2,000건을 넘으면 정리한다.
  - 스냅샷으로 복원하면 이전 `tab_id` 로 새 sessionKey 에 계승한다. 이를 위해 `restoreOne` 에 옛 tabId → 새 tabId 콜백을 추가한다.
  - 통지 없이 키가 바뀌는 경우는 주기적 대조로 잡는다.
- 작업 경로는 자동 감지 값(`tab.lastCwd`)만 쓴다. 수동 입력 칸은 없다.
- REST: `/api/session-meta`, `/api/projects`
- WS: 바뀐 행만 담은 델타 이벤트를 250ms 단위로 묶어 보낸다.
- 주의: `index.ts`·`McpToolService.ts` 를 고치므로 소비자 매니페스트를 커밋 직전에 한 번 재봉인한다. `SessionManager.ts` 와 authority 핀 파일은 건드리지 않는다.

## 공통 원칙
- `server/data/workspaces.json` 은 세션 복구용 데이터로 그대로 둔다. 새 DB 로 옮기거나 복사하지 않는다.
- 세션 관리 정보는 `sessions.db`(node:sqlite)에 둔다. 이 DB 를 쓸 수 없으면 이 기능만 꺼지고, 메시지는 지금처럼 원문으로 전달된다.
- 상위 이슈: #417. 설계 근거: #417 댓글들과 로컬 연구 문서 `docs/research/2026-12-10.session-board/`(01~04).
- 착수 전에 새 scope SRS 에 요구사항을 쓴다. TDD 로 진행한다.

### comment ice3x2 2026-12-10T05:14:28Z

설계 문서: **세션 관리 DB 컬럼과 도구 정리 (HTML)**
- 파일: https://github.com/Snoworca/BuilderGate/blob/main/docs/design/2026-12-10.session-board-db-and-tools.html

## #419 [세션 관리 2] 리드 보고함: 긴 메시지 자동 보관, 한 줄 알림, session.inbox, 읽음·처리함 표시

## 문제
- 하위 세션이 `message.send`(to: lead/coordinator)나 `reply_to_leader` 로 보낸 원문이 길이 제한 없이 곧바로 리드 터미널에 입력된다(`McpToolService.ts:369-391`, `index.ts` 의 `evaluateInputPolicy` 는 늘 통과).
- 서버에는 해시와 24자 미리보기만 남는다.
- 그래서 리드의 컨텍스트가 답장으로 가득 차고, 압축 뒤에는 어떤 보고를 처리했는지 알 수 없다.

## 범위 (1단계)
- `session_reports` 테이블: 보낸 세션, 받는 세션, 상태, 요약, 본문, 받은 시각, 읽은 시각, 처리한 시각, 처리 메모
- 리드·코디네이터에게 가는 메시지가 기준(초안 800자)을 넘으면 보고함에 저장한다. 리드 터미널에는 한 줄만 입력한다: 「누가 · 상태 · 앞부분 · 보고 ID」
- MCP `session.inbox`:
  - 안 읽은 보고, 처리 안 한 보고 목록
  - 보고 하나의 본문 읽기
  - 읽음·처리함 표시
- 압축 뒤에는 안 읽은 보고 목록만 보면 되게 한다(#413 결정 반영 표시와 같은 모양).
- 기존 요구사항 FR-MCP-011 을 승계(supersede)로 갱신한다.

## 결정할 것
- 자동 보관 기준 길이
- 짧은 메시지도 보고함에 기록할지

## 공통 원칙
- `server/data/workspaces.json` 은 세션 복구용 데이터로 그대로 둔다. 새 DB 로 옮기거나 복사하지 않는다.
- 세션 관리 정보는 `sessions.db`(node:sqlite)에 둔다. 이 DB 를 쓸 수 없으면 이 기능만 꺼지고, 메시지는 지금처럼 원문으로 전달된다.
- 상위 이슈: #417. 설계 근거: #417 댓글들과 로컬 연구 문서 `docs/research/2026-12-10.session-board/`(01~04).
- 착수 전에 새 scope SRS 에 요구사항을 쓴다. TDD 로 진행한다.

### comment ice3x2 2026-12-10T05:14:30Z

설계 문서: **세션 관리 DB 컬럼과 도구 정리 (HTML)**
- 파일: https://github.com/Snoworca/BuilderGate/blob/main/docs/design/2026-12-10.session-board-db-and-tools.html

## #420 [세션 관리 3] 리드가 작업 중일 때 받은 알림 묶기 (막힘은 즉시)

## 범위 (1단계)
- 리드·코디네이터가 작업 중(`busy`)일 때 들어온 보고 알림은 모아 두었다가, 작업이 끝나면 한 줄로 낸다. 예: 「보고 5건: 2 완료, 1 검토, 2 진행 — session.inbox 로 확인」
- 진행 상태가 `blocked`(막힘)인 보고는 묶지 않고 바로 보낸다.
- 결정 결과 전달의 보류 장치(`decisionDelivery.ts:70-111`)가 바쁨을 판단하는 방식을 재사용한다.
- 묶인 알림도 보고함 ID 로 원문을 찾을 수 있어야 한다.

## 기대 효과
- 보고마다 리드의 작업 중간에 끼어들던 일이 줄어든다.
- 추정으로는 컨텍스트 절감의 대부분이 이 장치에서 나온다.

## 공통 원칙
- `server/data/workspaces.json` 은 세션 복구용 데이터로 그대로 둔다. 새 DB 로 옮기거나 복사하지 않는다.
- 세션 관리 정보는 `sessions.db`(node:sqlite)에 둔다. 이 DB 를 쓸 수 없으면 이 기능만 꺼지고, 메시지는 지금처럼 원문으로 전달된다.
- 상위 이슈: #417. 설계 근거: #417 댓글들과 로컬 연구 문서 `docs/research/2026-12-10.session-board/`(01~04).
- 착수 전에 새 scope SRS 에 요구사항을 쓴다. TDD 로 진행한다.

### comment ice3x2 2026-12-10T05:14:32Z

설계 문서: **세션 관리 DB 컬럼과 도구 정리 (HTML)**
- 파일: https://github.com/Snoworca/BuilderGate/blob/main/docs/design/2026-12-10.session-board-db-and-tools.html

## #421 [세션 관리 4] MCP 도구: 생성 시 프로젝트·담당·목표, set_progress 보고 형식, whoami·assign·board

## 범위 (1단계)
- `session.open_agent`(현재 입력은 `profileId`, `leaderSessionKey` 뿐, `McpToolService.ts:425`)와 `terminal.create` 에 선택 인자를 더한다: `project`, `duty`, `goal`
  - 메타 저장에 실패해도 세션은 연다. 이때는 `metaRefused` 로 알린다.
  - `goal` 은 하위 세션의 첫 지시로 입력한다.
- `session.set_progress`:
  - 입력: `{state(enum), summary, detail?}`
  - 진행 보고와 리드 보고를 하나로 합친 길이다. 본문은 보고함(세션 관리 2)으로 간다.
  - `blocked` 는 사유가 필수다.
- `session.whoami` 응답에 자기 프로젝트, 담당, 목표, 팀장, 진행 상태, 보고 시각, 안 읽은 보고 수를 더한다.
- `session.assign`: 프로젝트, 담당, 목표, 메모를 지정한다.
  - 기본 대상은 자기 세션이다.
  - 다른 세션 지정은 리드(전체)와 코디네이터(자기 Workspace)만 할 수 있다.
- `session.board`: 맡긴 세션들의 목표, 진행 상태, 보고 시각, 「손이 필요함」 신호(입력 대기·결정 대기·막힘·실패)를 돌려준다.
- 새 권한 범위 `mcp:board.read`, `mcp:board.write` 와 오류 코드(`FIELD_SET_BY_SUPERVISOR`, `TARGET_OUTSIDE_WORKSPACE`, `FIELD_NOT_SELF_WRITABLE` 등)를 정한다.

## 공통 원칙
- `server/data/workspaces.json` 은 세션 복구용 데이터로 그대로 둔다. 새 DB 로 옮기거나 복사하지 않는다.
- 세션 관리 정보는 `sessions.db`(node:sqlite)에 둔다. 이 DB 를 쓸 수 없으면 이 기능만 꺼지고, 메시지는 지금처럼 원문으로 전달된다.
- 상위 이슈: #417. 설계 근거: #417 댓글들과 로컬 연구 문서 `docs/research/2026-12-10.session-board/`(01~04).
- 착수 전에 새 scope SRS 에 요구사항을 쓴다. TDD 로 진행한다.

### comment ice3x2 2026-12-10T05:14:35Z

설계 문서: **세션 관리 DB 컬럼과 도구 정리 (HTML)**
- 파일: https://github.com/Snoworca/BuilderGate/blob/main/docs/design/2026-12-10.session-board-db-and-tools.html

## #422 [세션 관리 5] 에이전트 안내: 서버 안내문, 도구 설명, 응답의 다음 행동 문구

## 범위 (1단계)
에이전트의 습관에 기대는 부분을 사용자 CLAUDE.md 가 아니라 BuilderGate 가 직접 관리하는 곳에서 안내한다.
- **MCP 서버 안내문:** 연결된 모든 에이전트에 들어가고 압축 뒤에도 남는다. 현재 2,293자, 한도 4,096자. 넣을 내용:
  - 하위 세션을 만들 때 프로젝트·담당·목표를 넘긴다.
  - 단계가 바뀌면 `set_progress` 를 부르고, 막히면 사유와 함께 `blocked` 로 보고한다.
  - 압축 뒤에는 `whoami` 와 `session.inbox` 로 임무와 안 읽은 보고를 확인한다.
- **도구 설명:** 위 행동을 각 도구 설명에 적는다.
- **응답의 다음 행동 문구:** 안내문보다 응답 문구를 더 잘 따른다는 것이 #355 에서 확인됐다.
  - 목표 없이 세션을 만들면 지정을 권한다.
  - 리드에게 메시지를 보내면 `set_progress` 를 권한다.
- 문구 초안은 로컬 문서 `04.agent-usability.md` 에 있다.

## 공통 원칙
- `server/data/workspaces.json` 은 세션 복구용 데이터로 그대로 둔다. 새 DB 로 옮기거나 복사하지 않는다.
- 세션 관리 정보는 `sessions.db`(node:sqlite)에 둔다. 이 DB 를 쓸 수 없으면 이 기능만 꺼지고, 메시지는 지금처럼 원문으로 전달된다.
- 상위 이슈: #417. 설계 근거: #417 댓글들과 로컬 연구 문서 `docs/research/2026-12-10.session-board/`(01~04).
- 착수 전에 새 scope SRS 에 요구사항을 쓴다. TDD 로 진행한다.

### comment ice3x2 2026-12-10T05:14:37Z

설계 문서: **세션 관리 DB 컬럼과 도구 정리 (HTML)**
- 파일: https://github.com/Snoworca/BuilderGate/blob/main/docs/design/2026-12-10.session-board-db-and-tools.html

## #423 [세션 관리 6] Claude Code hook: 압축 직후 임무와 안 읽은 보고를 컨텍스트에 넣기 (설정으로 켜고 끔)

## 범위
- 압축 뒤에는 에이전트가 스스로 `whoami` 를 부를 계기가 없다. 그래서 Claude Code 의 `SessionStart` hook(압축 직후에 실행되는 `compact`)으로 서버에서 그 세션의 임무를 받아 컨텍스트에 바로 넣는다. 넣는 내용: 프로젝트, 담당, 목표, 팀장, 진행 상태, 안 읽은 보고 수.
- 설치 방식: 서버를 시작할 때 각 Claude 설정 폴더에 사용량 기록 스크립트(statusline relay)를 넣는 방식을 따른다.
- 사용자 Claude 설정 파일을 고치는 일이므로 설정에서 켜고 끄게 한다. 기본값은 사용자에게 묻고 켜는 쪽을 권한다.

## 확인할 것
- hook 이 자기 sessionKey 를 아는 방법. 사람이 직접 띄운 에이전트에 `BUILDERGATE_MCP_SESSION_KEY` 같은 환경 변수가 있는지 확인한다.
- 인증 방식
- Codex 에 같은 hook 장치가 있는지. 없으면 Codex 는 안내문과 응답 문구만으로 동작한다.

## 공통 원칙
- `server/data/workspaces.json` 은 세션 복구용 데이터로 그대로 둔다. 새 DB 로 옮기거나 복사하지 않는다.
- 세션 관리 정보는 `sessions.db`(node:sqlite)에 둔다. 이 DB 를 쓸 수 없으면 이 기능만 꺼지고, 메시지는 지금처럼 원문으로 전달된다.
- 상위 이슈: #417. 설계 근거: #417 댓글들과 로컬 연구 문서 `docs/research/2026-12-10.session-board/`(01~04).
- 착수 전에 새 scope SRS 에 요구사항을 쓴다. TDD 로 진행한다.

### comment ice3x2 2026-12-10T05:14:39Z

설계 문서: **세션 관리 DB 컬럼과 도구 정리 (HTML)**
- 파일: https://github.com/Snoworca/BuilderGate/blob/main/docs/design/2026-12-10.session-board-db-and-tools.html

## #424 [세션 관리 7] 실측: 리드·코디네이터에게 들어간 입력의 건수와 길이 기록

## 범위 (1단계)
- 리드·코디네이터 세션에 MCP 메시지로 입력된 건수와 문자 수를 보낸 세션별, 시간대별로 기록한다. 본문은 남기지 않는다.
- 보고함과 알림 묶기를 적용하기 전과 후를 비교할 수 있게 한다.
- 현재 추정(하위 세션 10개, 시간당 보고 40건 기준: 87k → 25k 토큰/시간)은 측정값이 아니다. 이 기록으로 실제 효과를 확인한다.
- 사용자에게 보여 줄 곳은 진단 설정이나 로그 중에서 정한다.

## 공통 원칙
- `server/data/workspaces.json` 은 세션 복구용 데이터로 그대로 둔다. 새 DB 로 옮기거나 복사하지 않는다.
- 세션 관리 정보는 `sessions.db`(node:sqlite)에 둔다. 이 DB 를 쓸 수 없으면 이 기능만 꺼지고, 메시지는 지금처럼 원문으로 전달된다.
- 상위 이슈: #417. 설계 근거: #417 댓글들과 로컬 연구 문서 `docs/research/2026-12-10.session-board/`(01~04).
- 착수 전에 새 scope SRS 에 요구사항을 쓴다. TDD 로 진행한다.

### comment ice3x2 2026-12-10T05:14:41Z

설계 문서: **세션 관리 DB 컬럼과 도구 정리 (HTML)**
- 파일: https://github.com/Snoworca/BuilderGate/blob/main/docs/design/2026-12-10.session-board-db-and-tools.html
