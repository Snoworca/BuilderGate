# Input — issue #275

Source: https://github.com/Snoworca/BuilderGate/issues/275 (gh issue view 275)

- **증상**: Git 브랜치 칩 메뉴의 흐린 항목(예: 커밋하지 않은 변경 없음, 비교할 대상 없음)과 그 이유 설명이 메뉴에 보이지 않을 수 있다.
- **기대 동작**: 흐린(disabled) 항목도 메뉴에 남고 이유를 표시한다(FR-GIT-003 AC-2).
- **실제 동작**: `normalizeContextMenuItems` 가 `onClick` 도 하위 메뉴도 없는 항목을 버려, 흐린 항목이 사라진다.
- **재현 절차**: 보고되지 않음(코드 분석으로 발견, 브라우저 미확인).
- **환경·버전**: 보고되지 않음. HEAD 9c0d46aa.
