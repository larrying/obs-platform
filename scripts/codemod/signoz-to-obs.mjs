#!/usr/bin/env node
/**
 * codemod：把 SigNoz / Langfuse 源码改写成 @obs/ui 栈（T-005）
 *
 * 设计原则：
 * 1. 只做**机械可判定**的替换；判不准的写进报告的 manual 列表，交人工。
 * 2. 默认 dry-run，只打印 diff 摘要；`--write` 才落盘。
 * 3. 不做格式化（交给 prettier/eslint），不改业务逻辑。
 *
 * 用法：
 *   node scripts/codemod/signoz-to-obs.mjs <目录或文件> [--write] [--langfuse]
 *   node scripts/codemod/signoz-to-obs.mjs src/observe --write
 * 退出码：0 无 manual 项；2 存在 manual 项（需人工），便于 CI 卡口。
 */
import { readFileSync, writeFileSync, statSync, readdirSync } from 'node:fs';
import { join, extname, relative } from 'node:path';

const argv = process.argv.slice(2);
const write = argv.includes('--write');
const langfuseMode = argv.includes('--langfuse');
const targets = argv.filter((a) => !a.startsWith('--'));
if (targets.length === 0) {
  console.error('用法: node scripts/codemod/signoz-to-obs.mjs <目录|文件> [--write] [--langfuse]');
  process.exit(1);
}

/** @type {{name:string, re:RegExp, to:string|((m:string, ...g:string[])=>string), note:string}[]} */
const RULES = [
  // ---------- SigNoz ----------
  {
    name: 'signoz-ui-barrel',
    re: /from '@signozhq\/ui\/([a-z-]+)'/g,
    to: (_m, comp) => `from '@obs/ui'`,
    note: '@signozhq/ui/<comp> → @obs/ui（具名导出，可能需要补具名 import）',
  },
  {
    name: 'signoz-ui-root',
    re: /from '@signozhq\/ui'/g,
    to: `from '@obs/ui'`,
    note: '@signozhq/ui → @obs/ui',
  },
  {
    name: 'antd-core',
    re: /from 'antd'/g,
    to: `from '@obs/ui'`,
    note: 'antd → @obs/ui（Table/Form/Select/Modal 等同名导出；antd 专有 API 需人工核对）',
  },
  {
    name: 'antd-icons',
    re: /from '@ant-design\/icons'/g,
    to: `from 'lucide-react'`,
    note: '@ant-design/icons → lucide-react（图标名需映射，见 manual）',
  },
  {
    name: 'signoz-icons',
    re: /from '@signozhq\/icons'/g,
    to: `from 'lucide-react'`,
    note: '@signozhq/icons → lucide-react',
  },
  {
    name: 'signoz-design-tokens',
    re: /@signozhq\/design-tokens[^'"]*/g,
    to: `@obs/ui/tokens.css`,
    note: 'design-tokens → @obs/ui/tokens.css（同名变量别名）',
  },
  {
    name: 'react-query-v3',
    re: /from 'react-query'/g,
    to: `from '@tanstack/react-query'`,
    note: 'react-query v3 → @tanstack/react-query v5',
  },
  // ---------- Langfuse ----------
  {
    name: 'langfuse-radix',
    re: /from '@radix-ui\/([a-z-]+)'/g,
    to: (_m, comp) => `from '@obs/ui'`,
    note: '@radix-ui/react-<x> → @obs/ui（Langfuse 与我们的原子件同构，仅需改 import）',
  },
  {
    name: 'langfuse-trpc',
    re: /from '@trpc\/[a-z-]+'/g,
    to: `from '@obs/data'`,
    note: '@trpc → @obs/data（hook 调用形状需人工改写）',
  },
  {
    name: 'next-navigation',
    re: /from 'next\/navigation'/g,
    to: `from 'react-router-dom'`,
    note: 'next/navigation → react-router-dom（useRouter/useSearchParams 语义差异，见 manual）',
  },
  {
    name: 'next-themes',
    re: /from 'next-themes'/g,
    to: `from '@obs/theme'`,
    note: 'next-themes → @obs/theme（useTheme 同名）',
  },
];

/** 需要人工判断的模式（命中就进 manual） */
const MANUAL_PATTERNS = [
  { re: /\bkeepPreviousData\b/, note: 'rq v3 keepPreviousData → v5 placeholderData: keepPreviousData' },
  { re: /\buseInfiniteQuery\b/, note: 'rq v5 useInfiniteQuery 签名变化（initialPageParam/getNextPageParam 必填）' },
  { re: /\bapi\.[a-zA-Z0-9_]+\.use(Query|Mutation|InfiniteQuery)\b/, note: 'tRPC hook → useQuery({queryKey,queryFn})' },
  { re: /\buseRouter\(\)\.(push|replace|back)\b/, note: 'next useRouter → react-router useNavigate' },
  { re: /\bimport\s+\{[^}]*\bTable\b[^}]*\}\s+from 'antd'/, note: 'antd Table 的 columns/render 与 @obs/ui DataTable 基本一致，但 pagination/rowSelection 需核对' },
  { re: /\bForm\.Item\b/, note: 'antd Form.Item → @obs/ui FormField（name 路径语义一致）' },
  { re: /\.module\.scss'/, note: 'SCSS Modules 保留；确认变量已指向 @obs/ui/tokens.css' },
];

function walk(p, out = []) {
  const st = statSync(p);
  if (st.isDirectory()) {
    for (const e of readdirSync(p)) {
      if (e === 'node_modules' || e.startsWith('.')) continue;
      walk(join(p, e), out);
    }
  } else if (['.ts', '.tsx', '.css', '.scss'].includes(extname(p))) {
    out.push(p);
  }
  return out;
}

const files = targets.flatMap((t) => walk(t));
const report = { changed: [], manual: [], rules: {} };

for (const f of files) {
  let src = readFileSync(f, 'utf8');
  const before = src;
  for (const r of RULES) {
    if (langfuseMode && r.name.startsWith('signoz')) continue;
    if (!langfuseMode && r.name.startsWith('langfuse')) continue;
    const hits = src.match(r.re);
    if (!hits) continue;
    report.rules[r.name] = (report.rules[r.name] ?? 0) + hits.length;
    src = src.replace(r.re, r.to);
  }
  for (const m of MANUAL_PATTERNS) {
    if (m.re.test(src)) report.manual.push({ file: relative(process.cwd(), f), note: m.note });
  }
  // 去掉 'use client'（机械安全）
  const cleaned = src.replace(/^['"]use client['"];?\r?\n/m, '');
  if (cleaned !== before) {
    report.changed.push(relative(process.cwd(), f));
    if (write) writeFileSync(f, cleaned);
  }
}

const mode = write ? '写入' : 'dry-run';
console.log(`[codemod] ${mode} · 扫描 ${files.length} 文件 · 需改 ${report.changed.length} · 人工项 ${report.manual.length}`);
for (const [k, v] of Object.entries(report.rules)) console.log(`  规则 ${k}: ${v} 处`);
if (report.manual.length) {
  console.log('\n需人工处理：');
  for (const m of report.manual.slice(0, 60)) console.log(`  ${m.file}\n    ↳ ${m.note}`);
  if (report.manual.length > 60) console.log(`  … 其余 ${report.manual.length - 60} 项`);
}
if (!write) console.log('\n（未落盘，加 --write 执行）');
process.exit(report.manual.length ? 2 : 0);
