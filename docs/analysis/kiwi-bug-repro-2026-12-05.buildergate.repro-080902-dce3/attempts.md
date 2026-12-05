# 시도 기록

모든 실행은 격리된 임시 사본(`.git`·server/certs·server/data·자격 증명 파일 제외, node_modules 는 링크)에서 `env -i`(PATH, 임시 HOME, npm 캐시만)로 돌렸다. 명령마다 `timeout 180`, `--max-old-space-size=2048`.

| # | 부분 | 단계 | 원인 후보 | 테스트·명령 | 결과 | 출력 요약 |
|---|---|---|---|---|---|---|
| 1 | 358-1 | 1 | C1 | cwd=frontend: `node --experimental-strip-types --test --test-name-pattern="live stylesheets draw no colour" tests/unit/lightThemeTokens.test.ts` (기존 테스트, 새 파일 없음) | 재현 | fail 1: `inline colours; use a token from tokens.css`, actual `['components/UsageLimits/UsageLimits.css: .usage-mark-claude { color: #d97757 }']`, expected `[]` (lightThemeTokens.test.ts:447) |
| 2 | 358-2 | 1 | C1 | cwd=server: `BUILDERGATE_TEST_FILTER="preserves queued input across replay refresh" npx tsx src/test-runner.ts` 를 30회, 한 번에 한 프로세스 | 재현 안 됨 | pass=30 fail=0 (회당 약 1.8~3.3초). 평소 부하에서는 동기 테스트가 3초 경계에 닿지 않는다 |
| 3 | 358-2 | 1 | C1 | `repro-358-2.ts <advanceMs>` (테스트와 같은 스텁·같은 단계, handleInput 과 ACK 사이에 시계만 advanceMs 앞으로) | 실패 양상 결정적 재현 | 0 ms → `writeInput ["preserved"]` 통과, 2900 ms → 통과, 3001 ms → `writeInput []`, `input:rejected { reason: "timeout" }` — 테스트의 마지막 `assert.deepEqual(writeInput, ['preserved'])` 가 실패할 값 |

C2(앞선 테스트의 잔여 타이머·모듈 상태)는 정적으로 반증했다: WsRouter.ts 에 모듈 수준 가변 상태가 없고, 테스트 본문이 동기라 타이머가 끼어들 수 없다. test-runner.ts 에서 `Date.now` 를 바꾸는 테스트도 없다(`mock.timers` 는 setTimeout 만, 19926행).
