#!/usr/bin/env bash
# Run-pinned verification command for 2026-12-22.BuilderGate.session-board. Run from the repository (or lane worktree) root.
set -euo pipefail
ROOT="$(pwd)"
cd "$ROOT/server"
npx tsc --noEmit -p tsconfig.json
npx tsx src/test-runner.ts
shopt -s nullglob globstar
server_tests=(src/services/Mcp*.test.ts src/services/decision/decisionDelivery*.test.ts src/services/sessionBoard/**/*.test.ts src/schemas/settingsInventory.test.ts)
npx tsx --test --test-concurrency=1 "${server_tests[@]}"
cd "$ROOT/frontend"
npx tsc -b
node --experimental-strip-types --test --test-concurrency=1 tests/unit/i18nGuards.test.ts tests/unit/apiErrorMessages.test.ts
