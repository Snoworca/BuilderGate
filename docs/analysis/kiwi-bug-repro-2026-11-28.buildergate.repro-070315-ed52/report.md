# kiwi-bug-repro report — issue #275

- **Result**: `reproduced` (stage 1, attempt 1)
- **Symptom**: disabled git-chip menu items and their reasons disappear from the rendered menu.
- **Most likely cause** (high): `frontend/src/components/ContextMenu/contextMenuModel.ts:54-57` — `normalizeLevel` keeps an item only if it has `onClick` or children, ignoring `disabled`. `ContextMenu.tsx:453` renders the normalized list; `gitChipMenu.ts:30,33` builds disabled items without `onClick`.
- **Related requirement**: FR-GIT-003 AC-2 — disabled items take arrow focus and show the reason. The behaviour contradicts it, so this is a bug.
- **Reproduction test**: `frontend/tests/unit/contextMenuDisabledItems.test.ts` — `FR-GIT-003 AC-2: a disabled item without an action stays in the normalized menu with its reason`
- **Red output** (`node --experimental-strip-types --test tests/unit/contextMenuDisabledItems.test.ts`):

```
AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
+ actual - expected
  actual: [],
  expected: [ 'Show uncommitted changes', 'Compare' ],
```
