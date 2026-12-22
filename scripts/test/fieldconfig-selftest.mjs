#!/usr/bin/env node
// Compiles the dashboard fieldConfig unit selftest with the repo TypeScript compiler
// into a temp dir and runs it. No browser / server needed.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(new URL('../..', import.meta.url).pathname);
const out = mkdtempSync(join(tmpdir(), 'obs-fieldconfig-selftest-'));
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
  'src/components/dashboards/fieldConfig.ts',
  'src/components/dashboards/fieldConfig.selftest.ts',
], { cwd: root, encoding: 'utf8' });
if (build.status !== 0) {
  console.error(build.stdout || '');
  console.error(build.stderr || '');
  rmSync(out, { recursive: true, force: true });
  process.exit(build.status || 1);
}
const compiled = join(out, 'components/dashboards/fieldConfig.selftest.js');
if (!existsSync(compiled)) {
  console.error(`selftest output missing: ${compiled}\n${build.stdout || ''}\n${build.stderr || ''}`);
  rmSync(out, { recursive: true, force: true });
  process.exit(1);
}
const run = spawnSync(process.execPath, [compiled], { stdio: 'inherit' });
rmSync(out, { recursive: true, force: true });
process.exit(run.status || 0);
