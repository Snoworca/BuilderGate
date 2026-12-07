# 시도 기록

실행은 격리된 임시 사본에서 `env -i`(PATH, 임시 HOME, npm 캐시만), `timeout 180`, `--max-old-space-size=2048` 로 돌렸다. Codex 는 실행하지 않았다(회사 규정).

| # | 단계 | 원인 후보 | 테스트 | 결과 | 출력 요약 |
|---|---|---|---|---|---|
| 1 | 1 | C1 | server/src/services/McpMessageSendReplyWait.test.ts (cwd=server: `npx tsx --test src/services/McpMessageSendReplyWait.test.ts`) | 재현 (2/2 red, 둘 다 의도한 단언에서) | 결과 키 `ok, assignmentId, auditId, status`, 읽을 수 있는 글은 ID 둘과 `delivered` 뿐. 도구 설명은 "the receiver knows where to reply" 까지만 말하고 답이 보낸 쪽 터미널에 나중에 온다는 것·기다리라는 것은 없다. 준비 단계 단언(`ok === true`, 전달 1건)은 통과했으므로 하네스 결함이 아니다 |

C2(기본 paste 로 답이 제출되지 않음)와 C3(Codex 가 안내문을 읽지 않음)는 1단계에서 재현이 끝나 따로 시도하지 않았다. C3 은 정적으로 약하다: 안내문에도 기다림 안내가 없으므로 Codex 가 읽어도 해결되지 않는다.
