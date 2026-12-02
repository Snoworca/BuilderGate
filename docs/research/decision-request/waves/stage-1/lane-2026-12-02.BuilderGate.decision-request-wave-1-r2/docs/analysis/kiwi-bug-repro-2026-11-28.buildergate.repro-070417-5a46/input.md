# Input — issue #277

Source: https://github.com/Snoworca/BuilderGate/issues/277 (gh issue view 277 --comments)

- **증상**: 두 서버가 서로에게 나가는 링크를 가지면 각자 상대의 들어오는 연결을 `PEER_NAME_IN_USE` 로 거절해 영영 연결되지 않는다.
- **기대 동작**: 서로 연결 코드를 쓴 두 서버(또는 방 링크 + 연락처 링크)는 연결된다 — 연결 코드를 붙여넣으면 상대 수락 없이 연결된다(FR-MSG-008 AC-4).
- **실제 동작**: 양쪽 모두 `disconnected`, `lastError: PEER_NAME_IN_USE` (#274 연구, #267 H2 실험).
- **재현 절차**: 두 사람이 서로 연결 코드를 주고받는다.
- **환경·버전**: HEAD 9c0d46aa.
