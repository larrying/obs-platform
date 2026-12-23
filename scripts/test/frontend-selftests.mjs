#!/usr/bin/env node
// Compiles all dashboard/explore pure-logic selftests with the repo TypeScript
// compiler into a temp dir and runs each; no browser/server required.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(new URL('../..', import.meta.url).pathname);
const tests = [
  'src/components/dashboards/fieldConfig.selftest.ts',
  'src/lib/promQuery.selftest.ts',
  'src/lib/surfaceRoutes.selftest.ts',
  'src/lib/quickFilters.selftest.ts',
  'src/components/dashboards/panelData.selftest.ts',
  'src/components/dashboards/layout.selftest.ts',
  'src/components/dashboards/timeRange.selftest.ts',
  'src/components/dashboards/docDiff.selftest.ts',
];
const out = mkdtempSync(join(tmpdir(), 'obs-frontend-selftests-'));
const tsc = join(root, 'node_modules', '.bin', 'tsc');
const build = spawnSync(tsc, [
  '--ignoreConfig',
  '--noCheck',
  '--outDir', out,
  '--module', 'commonjs',
  '--moduleResolution', 'bundler',
  '--target', 'es2022',
  '--skipLibCheck',
  '--noEmit', 'false',
  ...tests,
], { cwd: root, encoding: 'utf8' });
if (build.status !== 0) {
  console.error(build.stdout || '');
  console.error(build.stderr || '');
  rmSync(out, { recursive: true, force: true });
  process.exit(build.status || 1);
}
let failed = 0;
for (const source of tests) {
  const compiled = join(out, source.replace(/^src\//, '').replace(/\.ts$/, '.js'));
  if (!existsSync(compiled)) {
    console.error(`selftest output missing: ${compiled}`);
    failed = 1;
    continue;
  }
  const run = spawnSync(process.execPath, [compiled], { stdio: 'inherit' });
  if (run.status !== 0) failed = 1;
}
rmSync(out, { recursive: true, force: true });
if (failed) process.exit(1);
console.log(`frontend selftests passed (${tests.length} suites)`);
