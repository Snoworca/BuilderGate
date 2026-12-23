// PERF-BGSTAB-034: windows that are not on screen at start must not be in the entry chunk.
// Walks the static import graph from src/main.tsx the way the bundler does (type-only imports
// and dynamic import() do not pull a module into the chunk) and asserts none of the heavy
// windows or their libraries are reachable from it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const src = join(root, 'src');

// `import x from '...'`, `import { a } from '...'`, `export * from '...'`, `import '...'`.
// Group 1 marks a type-only import, which the bundler drops.
const STATIC_IMPORT = /(?:^|[\n;])\s*(?:import|export)\s+(type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?['"]([^'"]+)['"]/g;

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

function resolveRelative(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Every module statically reachable from main.tsx: source files by path, packages by name. */
function staticGraph(): { files: Set<string>; packages: Set<string>; parent: Map<string, string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const parent = new Map<string, string>();
  const entry = join(src, 'main.tsx');
  const queue = [entry];
  files.add(entry);
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (!/\.(ts|tsx)$/.test(file)) continue;
    const text = stripComments(readFileSync(file, 'utf8'));
    for (const match of text.matchAll(STATIC_IMPORT)) {
      if (match[1]) continue;
      const spec = match[2];
      if (spec.startsWith('.')) {
        const target = resolveRelative(file, spec);
        if (target && !files.has(target)) {
          files.add(target);
          parent.set(target, file);
          queue.push(target);
        }
      } else {
        const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
        if (!packages.has(name)) parent.set(`pkg:${name}`, file);
        packages.add(name);
      }
    }
  }
  return { files, packages, parent };
}

const graph = staticGraph();

/** The import path from main.tsx to `key`, for the failure message. */
function chain(key: string): string {
  const steps: string[] = [];
  let current: string | undefined = key;
  while (current) {
    steps.push(current.startsWith('pkg:') ? current : relative(root, current));
    current = graph.parent.get(current);
  }
  return steps.reverse().join(' -> ');
}

const LAZY_WINDOWS = [
  'src/components/editor/EditorWindow.tsx',
  'src/components/editor/EditorDocumentPanel.tsx',
  'src/editor/index.ts',
  'src/components/fileExplorer/FileExplorerWindow.tsx',
  'src/components/Git/GitWindow.tsx',
  'src/components/decision/DecisionWindow.tsx',
  'src/components/Messenger/MessengerWindow.tsx',
  'src/components/MemoryViewer/MemoryViewerWindow.tsx',
  'src/components/Settings/SettingsPage.tsx',
  'src/components/McpControlManager/McpControlDialog.tsx',
  'src/components/Loop/LoopDialog.tsx',
];

const LAZY_PACKAGES = ['@codemirror/view', '@codemirror/state', 'katex', 'shiki', 'react-markdown', 'mermaid'];

test('PERF-BGSTAB-034 AC-1: the graph walk sees the startup modules (control)', () => {
  // Without this, a walk that found nothing would pass every absence below.
  for (const eager of ['src/App.tsx', 'src/components/editor/EditorWindowLayer.tsx', 'src/hooks/useEditorWindows.ts', 'src/components/Messenger/useMessenger.ts']) {
    assert.ok(graph.files.has(join(root, eager)), `${eager} should be statically reachable from main.tsx`);
  }
  for (const pkg of ['react', 'react-dom', '@xterm/xterm']) {
    assert.ok(graph.packages.has(pkg), `${pkg} should be statically reachable from main.tsx`);
  }
});

test('PERF-BGSTAB-034 AC-1: windows not on screen at start are not statically reachable from the entry', () => {
  const reachable = LAZY_WINDOWS.filter((path) => graph.files.has(join(root, path)));
  assert.deepEqual(reachable, [], reachable.map((path) => chain(join(root, path))).join('\n'));
});

test('PERF-BGSTAB-034 AC-1: the editor and markdown libraries are not statically reachable from the entry', () => {
  const reachable = LAZY_PACKAGES.filter((name) => graph.packages.has(name));
  assert.deepEqual(reachable, [], reachable.map((name) => chain(`pkg:${name}`)).join('\n'));
});

test('PERF-BGSTAB-034 AC-2: App loads each such window through lazy() and draws a loading state while it arrives', () => {
  const app = readFileSync(join(src, 'App.tsx'), 'utf8');
  for (const [name, path] of [
    ['EditorWindow', './components/editor/EditorWindow'],
    ['FileExplorerWindow', './components/fileExplorer/FileExplorerWindow'],
    ['GitWindow', './components/Git/GitWindow'],
    ['DecisionWindow', './components/decision/DecisionWindow'],
    ['MessengerLayer', './components/Messenger/MessengerWindow'],
    ['SettingsPage', './components/Settings/SettingsPage'],
  ]) {
    const escaped = path.replace(/[./]/g, '\\$&');
    assert.match(app, new RegExp(`const ${name} = lazy\\(\\(\\) => import\\('${escaped}'\\)`), `${name} is not loaded with lazy(import('${path}'))`);
    assert.match(app, new RegExp(`<Suspense[^>]*fallback=\\{[^}]*LazyWindowFallback[^}]*\\}>\\s*<${name}\\b`), `<${name}> is not inside a Suspense with LazyWindowFallback`);
  }
});
