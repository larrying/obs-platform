import { parseDurationMs, resolvePanelTime } from './timeRange.js';

let failures = 0;
function check(name: string, condition: boolean, detail = '') {
  if (!condition) {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ' · ' + detail : ''}`);
  } else {
    console.log(`PASS  ${name}`);
  }
}

const parent = { from: 1_000_000, to: 1_060_000 }; // 1 minute window
const over = resolvePanelTime({ timeFrom: '1d' }, parent, true);
check('C9 timeFrom can extend earlier than relative parent from',
  over.overridden && over.from === parent.to - 86_400_000 && over.from < parent.from && over.to === parent.to,
  JSON.stringify(over));

const absoluteParent = resolvePanelTime({ timeFrom: '1h' }, parent, false);
check('C9 timeFrom ignored with warning for absolute parent time',
  !absoluteParent.overridden && absoluteParent.from === parent.from &&
  absoluteParent.warnings.some(w => w.includes('绝对时间范围')),
  JSON.stringify(absoluteParent));

const shifted = resolvePanelTime({ timeShift: '5m', compareWith: 'previous' }, parent, true);
check('C9 timeShift + Compare computes previous window',
  shifted.from === parent.from - 300_000 && shifted.to === parent.to - 300_000 &&
  shifted.compareFrom === shifted.from - 60_000 && shifted.compareTo === shifted.to - 60_000 &&
  shifted.compare && shifted.colorMode === 'standard',
  JSON.stringify(shifted));

check('C9 duration parsing supports ms/s/m/h/d/w',
  parseDurationMs('500ms') === 500 && parseDurationMs('2m') === 120_000 &&
  parseDurationMs('-1h') === -3_600_000 && parseDurationMs('2d') === 2 * 86_400_000 &&
  parseDurationMs('1w') === 7 * 86_400_000 && parseDurationMs('auto') === null);

if (failures > 0) throw new Error(`${failures} timeRange selftest(s) failed`);
console.log('timeRange selftest passed');
