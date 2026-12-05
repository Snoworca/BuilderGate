#!/usr/bin/env bash
# Run-pinned verification command for 2026-12-06.BuilderGate.messenger-attachments. Run from the repository (or lane worktree) root.
set -euo pipefail
ROOT="$(pwd)"
cd "$ROOT/server"
npx tsc --noEmit -p tsconfig.json
npx tsx src/test-runner.ts
shopt -s nullglob
server_tests=(src/services/messenger/*.test.ts src/routes/messenger*.test.ts src/services/McpRoomTools*.test.ts src/services/decision/*.test.ts src/routes/decision*.test.ts src/routes/htmlView*.test.ts src/services/McpServerInstructionsLength.test.ts src/services/McpDecision*.test.ts)
npx tsx --test --test-concurrency=1 "${server_tests[@]}"
cd "$ROOT/frontend"
npx tsc -b
node --experimental-strip-types --test --test-concurrency=1 tests/unit/i18nGuards.test.ts tests/unit/lightThemeTokens.test.ts tests/unit/apiErrorMessages.test.ts
fe_tests=(tests/unit/decision*.test.ts tests/unit/messenger*.test.ts tests/unit/msgr*.test.ts tests/unit/room*.test.ts tests/unit/attachment*.test.ts tests/unit/photo*.test.ts tests/unit/settings*.test.ts tests/unit/*SettingDom.test.ts tests/unit/*SettingsCard.test.ts)
npx tsx --tsconfig tsconfig.test.json --experimental-test-module-mocks --import ./tests/unit/assetStubLoader-register.mjs --test --test-concurrency=1 "${fe_tests[@]}"
