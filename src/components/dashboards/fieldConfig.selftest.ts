import {
  applyPanelTransformations,
  dataFramesToSeries,
  seriesToDataFrames,
  type Raw,
} from './fieldConfig.js';
import type { QuerySeries } from '../../data/metricPromApi';

let failures = 0;
function check(name: string, condition: boolean, detail = '') {
  if (!condition) {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ' · ' + detail : ''}`);
  } else {
    console.log(`PASS  ${name}`);
  }
}

const baseSeries: QuerySeries[] = [
  {
    refId: 'A',
    name: 'http_requests_total',
    labels: { cluster: 'main', region: 'prod', instance: 'host-1' },
    points: [[1000, -4], [2000, 6], [3000, 10]],
  },
  {
    refId: 'A',
    name: 'http_requests_total',
    labels: { cluster: 'main', instance: 'host-1' },
    points: [[2000, 5], [3000, 7], [4000, 9]],
  },
];

// 1) DataFrame/Field model round-trip
const frames = seriesToDataFrames(baseSeries);
check('DataFrame has Time/Value + string label fields',
  frames[0].fields.some(f => f.name === 'Time' && f.type === 'time') &&
  frames[0].fields.some(f => f.name === 'Value' && f.type === 'number') &&
  frames[0].fields.some(f => f.name === 'cluster' && f.type === 'string'));
const roundTrip = dataFramesToSeries(frames);
check('DataFrame -> QuerySeries round-trip preserves points/labels/name',
  JSON.stringify(roundTrip) === JSON.stringify(baseSeries), JSON.stringify(roundTrip));

// 2) organize
const organized = applyPanelTransformations(baseSeries, [{
  id: 'organize',
  options: {
    indexByName: { cluster: 0, instance: 1 },
    excludeByName: { region: true },
    renameByName: { cluster: 'cluster_name' },
  },
}]);
const orgKeys = Object.keys(organized.series[0].labels);
check('organize reorders/renames/excludes fields',
  JSON.stringify(orgKeys) === JSON.stringify(['cluster_name', 'instance']) &&
  organized.series[0].labels.cluster_name === 'main' && !('region' in organized.series[0].labels),
  JSON.stringify(orgKeys));

// 3) renameByRegex
const renamed = applyPanelTransformations(baseSeries, [{
  id: 'renameByRegex',
  options: { regex: '^http_', renamePattern: 'req_' },
}]);
const renamedFields = applyPanelTransformations(baseSeries, [{
  id: 'renameByRegex',
  options: { regex: '^instance$', renamePattern: 'host' },
}]);
check('renameByRegex renames series name and label field names',
  renamed.series[0].name === 'req_requests_total' &&
  'host' in renamedFields.series[0].labels && !('instance' in renamedFields.series[0].labels),
  JSON.stringify({ name: renamed.series[0].name, labels: renamedFields.series[0].labels }));

// 4) filterFieldsByName
const filtered = applyPanelTransformations(baseSeries, [{
  id: 'filterFieldsByName',
  options: { include: ['cluster'], exclude: ['region'] },
}]);
check('filterFieldsByName keeps only matching fields',
  filtered.series.length === 2 &&
  JSON.stringify(Object.keys(filtered.series[0].labels)) === JSON.stringify(['cluster']),
  JSON.stringify(filtered.series.map(s => s.labels)));
const dropped = applyPanelTransformations(baseSeries, [{
  id: 'filterFieldsByName',
  options: { exclude: ['http_requests_total'] },
}]);
check('filterFieldsByName exclude by series name drops matching frame', dropped.series.length === 0);

// 5) merge on common labels
const merged = applyPanelTransformations(baseSeries, [{
  id: 'merge',
  options: { name: 'merged' },
}]);
const mergedSeries = merged.series[0];
check('merge groups by common key fields and merges Time/Value rows',
  merged.series.length === 1 &&
  JSON.stringify(mergedSeries.labels) === JSON.stringify({ cluster: 'main', instance: 'host-1' }) &&
  JSON.stringify(mergedSeries.points) === JSON.stringify([[1000, -4], [2000, 5], [3000, 7], [4000, 9]]),
  JSON.stringify(mergedSeries));

// 6) calculateField modes
const single: QuerySeries[] = [{
  refId: 'A', name: 'm', labels: {}, points: [[1, -2], [2, 0], [3, 4]],
}];
const abs = applyPanelTransformations(single, [{
  id: 'calculateField', options: { mode: 'unary', operation: 'abs' },
}]);
const binary = applyPanelTransformations(single, [{
  id: 'calculateField', options: { mode: 'binary', operator: '*', value: 2 },
}]);
const cumulative = applyPanelTransformations(single, [{
  id: 'calculateField', options: { mode: 'cumulative' },
}]);
const indexed = applyPanelTransformations(single, [{
  id: 'calculateField', options: { mode: 'index' },
}]);
const reduced = applyPanelTransformations(baseSeries, [{
  id: 'calculateField', options: { mode: 'reduceRow', alias: 'total', reduce: { reducer: 'sum' } },
}]);
const unknown = applyPanelTransformations(single, [{ id: 'does-not-exist', options: {} as Raw }]);
check('calculateField unary/binary/cumulative/index/reduceRow',
  JSON.stringify(abs.series[0].points) === JSON.stringify([[1, 2], [2, 0], [3, 4]]) &&
  JSON.stringify(binary.series[0].points) === JSON.stringify([[1, -4], [2, 0], [3, 8]]) &&
  JSON.stringify(cumulative.series[0].points) === JSON.stringify([[1, -2], [2, -2], [3, 2]]) &&
  JSON.stringify(indexed.series[0].points) === JSON.stringify([[1, 0], [2, 1], [3, 2]]) &&
  reduced.series[0].name === 'total' &&
  JSON.stringify(reduced.series[0].points) === JSON.stringify([[1000, -4], [2000, 11], [3000, 17], [4000, 9]]),
  JSON.stringify({ abs: abs.series, binary: binary.series, cumulative: cumulative.series, reduced: reduced.series }));
check('unknown transformation warns without mutating input',
  unknown.warnings.length === 1 && unknown.series[0].points.length === 3, JSON.stringify(unknown.warnings));

if (failures > 0) {
  throw new Error(`${failures} fieldConfig selftest(s) failed`);
}
console.log('fieldConfig selftest passed');
