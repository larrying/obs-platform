// 手算断言：每个期望值都是算出来的常数，不依赖运行时时钟/时区/语言环境。
import { fmtDuration, fmtRelative, fmtTime, parseWindow } from './time';
import { fmtBytes, fmtCompact, fmtNum, fmtPct } from './number';

export interface FormatSelftestCase {
  name: string;
  expected: string;
  actual: string;
  ok: boolean;
}

/** 固定基准时刻（1_700_000_050_000 = 2023-11-14T22:14:10Z），让窗口断言可复现。 */
const NOW = 1_700_000_050_000;

function check(name: string, expected: string, run: () => string): FormatSelftestCase {
  const actual = run();
  return { name, expected, actual, ok: actual === expected };
}

export function runFormatSelftest(): FormatSelftestCase[] {
  const win = parseWindow('6h', NOW);
  return [
    // to = ceil(1700000050000/60000)*60000 = 1700000100000；from = to - 6h = 1699978500000
    check('parseWindow(6h) 对齐到整分钟', '1699978500000~1700000100000', () => `${win.from}~${win.to}`),
    // new Date(2024, 4, 5, 3, 4, 5) 是本地时间，fmtTime 不打时区，故与运行环境无关
    check('fmtTime 本地时刻', '03:04:05', () => fmtTime(new Date(2024, 4, 5, 3, 4, 5).getTime())),
    check('fmtDuration 毫秒→秒', '1.50s', () => fmtDuration(1500)),
    // 90s 差 → floor(90000/60000) = 1
    check('fmtRelative 分钟级', '1 分钟前', () => fmtRelative(NOW - 90_000, NOW)),
    check('fmtNum 千分位', '1,234,567', () => fmtNum(1234567)),
    // 1536 / 1024 = 1.5
    check('fmtBytes 1024 进制', '1.5 KB', () => fmtBytes(1536)),
    check('fmtPct 已是百分点', '12.3%', () => fmtPct(12.34)),
    // 2_500_000 / 1e6 = 2.5
    check('fmtCompact 百万档', '2.5M', () => fmtCompact(2_500_000)),
  ];
}

/** 任一断言失败就抛错（可作为启动自检/CI 断言调用）。 */
export function assertFormatSelftest(): void {
  const failed = runFormatSelftest().filter(c => !c.ok);
  if (!failed.length) return;
  const detail = failed.map(c => `${c.name}：期望 ${c.expected}，实际 ${c.actual}`).join('；');
  throw new Error(`format selftest 失败：${detail}`);
}
