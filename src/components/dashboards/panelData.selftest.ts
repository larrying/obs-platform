import type { QuerySeries } from '../../data/metricPromApi.js';
import type { DashboardPanel } from './model.js';
import { heatmapMatrix, histogramBuckets, panelReduceCalc, reduceSeriesValue } from './panelData.js';

let failures = 0;
function check(name: string, condition: boolean, detail = '') {
  if (!condition) {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ' · ' + detail : ''}`);
  } else {
    console.log(`PASS  ${name}`);
  }
}

const panel = (calcs: string[]): DashboardPanel => ({
  id: 1, pathId: 'stat-1-0', type: 'stat', title: 'Test', description: '',
  raw: { id: 1, type: 'stat', options: { reduceOptions: { calcs } } },
  gridPos: { x: 0, y: 0, w: 12, h: 8 },
  targets: [], fieldConfig: { defaults: {}, overrides: [] }, options: { reduceOptions: { calcs } },
  transformations: [], datasourceType: 'prometheus',
});
const series = (points: [number, number][], labels: Record<string, string> = {}): QuerySeries => ({
  refId: 'A', name: 'A', labels, points,
});

check('C4 reduceOptions calc parsing and reduce values',
  panelReduceCalc(panel(['mean'])) === 'mean' &&
  panelReduceCalc(panel([])) === 'lastNotNull' &&
  reduceSeriesValue(series([[1, 2], [2, 4], [3, 6]]), 'mean') === 4 &&
  reduceSeriesValue(series([[1, 2], [2, 4], [3, 6]]), 'lastNotNull') === 6 &&
  reduceSeriesValue(series([[1, -2], [2, 4], [3, 6]]), 'min') === -2 &&
  reduceSeriesValue(series([[1, -2], [2, 4], [3, 6]]), 'max') === 6 &&
  reduceSeriesValue(series([[1, 2], [2, 4], [3, 6]]), 'sum') === 12 &&
  reduceSeriesValue(series([[1, 2], [2, 4], [3, 6]]), 'count') === 3 &&
  reduceSeriesValue(series([[1, 2]]), 'first') === 2,
  JSON.stringify([panelReduceCalc(panel(['mean'])), reduceSeriesValue(series([[1, 2], [2, 4], [3, 6]]), 'mean')]));

check('C4 empty/missing values return null or skip NaN',
  reduceSeriesValue(series([]), 'lastNotNull') === null &&
  reduceSeriesValue(series([[1, Number.NaN], [2, Number.NaN]]), 'lastNotNull') === null &&
  reduceSeriesValue(series([[1, 2], [2, Number.NaN]]), 'lastNotNull') === 2 &&
  reduceSeriesValue(series([[1, 2], [2, Number.NaN]]), 'count') === 1 &&
  reduceSeriesValue(series([[1, 2], [2, Number.NaN]]), 'sum') === 2);

const histSeries = [
  series([[1, 0], [2, 5]], { le: '1' }),
  series([[1, 0], [2, 2]], { le: '0.1' }),
  series([[1, 0], [2, 10]], { le: '5' }),
  series([[1, 0], [2, 99]], { job: 'prom' }),
  series([[1, 0], [2, 3]], { le: '0.5' }),
];
const buckets = histogramBuckets(histSeries, 'lastNotNull');
check('C4 histogram buckets use le labels sorted and ignore non-bucket series',
  buckets.length === 4 &&
  JSON.stringify(buckets.map(b => b.le)) === JSON.stringify([0.1, 0.5, 1, 5]) &&
  JSON.stringify(buckets.map(b => b.value)) === JSON.stringify([2, 3, 5, 10]) &&
  histogramBuckets(histSeries, 'mean').length === 4 &&
  histogramBuckets([], 'lastNotNull').length === 0,
  JSON.stringify(buckets));

const heatSeries = [
  series([[0, 1], [60_000, 2], [119_999, 3]], { instance: 'a' }),
  series([[0, 4], [30_000, 5]], { instance: 'b' }),
];
const matrix = heatmapMatrix(heatSeries, { from: 0, to: 120_000 });
check('C4 heatmap builds 2D time-bucket x series matrix',
  matrix.xLabels.length === 12 &&
  JSON.stringify(matrix.yLabels) === JSON.stringify(['instance=a', 'instance=b']) &&
  JSON.stringify(matrix.data) === JSON.stringify([
    [0, 0, 1], [6, 0, 2], [11, 0, 3],
    [0, 1, 4], [3, 1, 5],
  ]) &&
  heatmapMatrix([], { from: 0, to: 1000 }).data.length === 0,
  JSON.stringify(matrix));

if (failures > 0) throw new Error(`${failures} panelData selftest(s) failed`);
console.log('panelData selftest passed');
