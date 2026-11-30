# Cause candidates

1. **high** — `normalizeLevel` drops any item without `onClick` and without children, regardless of `disabled`.
   - `frontend/src/components/ContextMenu/contextMenuModel.ts:54-57`
   - Rendered menus pass through it: `frontend/src/components/ContextMenu/ContextMenu.tsx:453`.
   - The git chip's disabled items carry no `onClick`: `frontend/src/components/Git/gitChipMenu.ts:30,33`.
   - Smallest failing unit: `normalizeContextMenuItems`.

Related requirement: FR-GIT-003 AC-2 (disabled items still take arrow focus and show the reason).
