#!/usr/bin/env bash
# Run-pinned verification command for 2026-12-05.BuilderGate.decision-html-export. Run from the repository (or lane worktree) root.
set -euo pipefail
ROOT="$(pwd)"
cd "$ROOT/server"
npx tsc --noEmit -p tsconfig.json
npx tsx src/test-runner.ts
shopt -s nullglob
server_tests=(src/services/decision/*.test.ts src/services/McpDecision*.test.ts src/routes/decision*.test.ts src/services/McpManagementTools.test.ts src/services/McpSecurity*.test.ts src/services/McpMessageSendReplyWait.test.ts src/services/McpServerInstructionsLength.test.ts src/services/McpAliasAndSender.test.ts src/services/McpModernProtocol.test.ts)
npx tsx --test --test-concurrency=1 "${server_tests[@]}"
cd "$ROOT/frontend"
npx tsc -b
node --experimental-strip-types --test --test-concurrency=1 tests/unit/i18nGuards.test.ts tests/unit/mobileDrawerMenu.test.ts tests/unit/lightThemeTokens.test.ts tests/unit/apiErrorMessages.test.ts
fe_tests=(tests/unit/decision*.test.ts)
npx tsx --tsconfig tsconfig.test.json --experimental-test-module-mocks --import ./tests/unit/assetStubLoader-register.mjs --test --test-concurrency=1 "${fe_tests[@]}"
