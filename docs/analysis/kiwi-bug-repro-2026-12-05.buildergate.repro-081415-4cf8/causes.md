# 원인 후보

| ID | 무엇이 잘못됐나 | 근거 | 확신도 | 가장 작은 단위 |
|---|---|---|---|---|
| C1 | message.send 가 성공하면 `{ ok: true, assignmentId, auditId, status: 'delivered' }` 만 돌려준다. 답이 나중에 보낸 쪽 터미널에 입력으로 온다는 것, 그래서 차례를 마치고 기다려야 한다는 것을 결과·도구 설명·서버 안내문 어디에서도 말하지 않는다. 안내문은 받는 쪽에게 "[from: …] 으로 시작하는 입력에는 message.send 로 답하라" 고만 말한다. 'delivered' 만 받은 에이전트는 답이 어디로 오는지 모르므로 terminal.read 등으로 찾아다닌다 | server/src/services/McpToolService.ts:1676-1681 (deliverMcpMessage 성공 반환), McpToolService.ts:3199-3203 (도구 설명), McpToolService.ts:214-216 (안내문의 받는 쪽 문장), McpToolService.ts:200-225 (안내문 전체에 기다림 안내 없음) | high (증상과 이슈의 첫 후보에 그대로 맞고, 세 곳 모두 정적으로 확인됨) | createMcpToolService().callTool('buildergate.message.send') 의 결과와 listTools() 의 설명 |
| C2 | 기본 전달 방식이 paste(Enter 없음)다. 받는 쪽이 deliveryMode 없이 답하면 그 답은 보낸 쪽 입력칸에 붙기만 하고 제출되지 않으므로, 차례를 마친 에이전트에게는 새 차례가 오지 않는다. 안내문은 답할 때 submit 을 쓰라고 말하지 않는다 | McpToolService.ts:1918-1919 (resolveDeliveryMode 기본 paste), server/src/index.ts:633, McpToolService.ts:211-212 | medium (기다린 뒤에도 답을 못 받는 이유는 되지만, "기다리지 않는다" 는 증상의 직접 원인은 아니다) | 같은 결과 + 안내문 |
| C3 | Codex 가 서버 안내문을 읽지 않거나 잘라서 읽는다 | docs/research/2026-12-02.skills-over-mcp.md:77 (Codex 문서: "Codex reads the MCP instructions field returned during initialization"), server/src/services/McpServerInstructionsLength.test.ts | low (조사 문서상 Codex 는 안내문을 읽는다. 그리고 안내문에도 기다림 안내가 없으므로 읽어도 해결되지 않는다) | — |

## 관련 요구

- FR-MCP-011 (stable, implemented): 보낸 쪽 태그로 "받는 에이전트가 어느 sessionKey 로 답할지 안다" 를 정한다. AC-5·AC-7 은 안내문·도구 설명이 말해야 할 것을 나열하지만, 보낸 쪽이 답을 기다려야 한다는 문장은 없다.
- FR-MCP-002 (planned): MCP 메시지 공용 입력 게이트웨이.
- 참고 선례: FR-MSG-007 — room.send 결과에 "waiting-host 면 기다리지 말고 하던 일을 계속할 것" 같은 행동 안내를 담는다.
