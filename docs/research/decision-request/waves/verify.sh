#!/usr/bin/env bash
# Run-pinned verification command for 2026-12-02.BuilderGate.decision-request. Run from the repository (or lane worktree) root.
set -euo pipefail
ROOT="$(pwd)"
cd "$ROOT/server"
npx tsc --noEmit -p tsconfig.json
npx tsx src/test-runner.ts
shopt -s nullglob
server_tests=(src/services/decision/*.test.ts src/services/McpDecision*.test.ts src/routes/decision*.test.ts src/services/McpManagementTools.test.ts src/services/McpSecurity*.test.ts)
if [ ${#server_tests[@]} -gt 0 ]; then npx tsx --test "${server_tests[@]}"; fi
cd "$ROOT/frontend"
npx tsc -b
node --experimental-strip-types --test tests/unit/i18nGuards.test.ts tests/unit/mobileDrawerMenu.test.ts
fe_tests=(tests/unit/decision*.test.ts)
if [ ${#fe_tests[@]} -gt 0 ]; then npx tsx --tsconfig tsconfig.test.json --experimental-test-module-mocks --import ./tests/unit/assetStubLoader-register.mjs --test "${fe_tests[@]}"; fi
