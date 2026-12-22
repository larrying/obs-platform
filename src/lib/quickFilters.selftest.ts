import { setLabelMatcher } from './promQuery.js';
import {
  duplicateLabelSet,
  filterValues,
  matcherFromValues,
  mergeUnique,
  parseMatcherValues,
  valuesFromResult,
  visibleResultValues,
  visibleSlice,
} from './quickFilters.js';

let failures = 0;
function check(name: string, condition: boolean, detail = '') {
  if (!condition) {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ' · ' + detail : ''}`);
  } else {
    console.log(`PASS  ${name}`);
  }
}

const inMulti = matcherFromValues('host', ['a', 'b'], false);
const notInMulti = matcherFromValues('host', ['a', 'b'], true);
const inOne = matcherFromValues('host', ['a'], false);
const only = matcherFromValues('host', ['b'], false);
check('B2 IN/NOT IN matcher serialization and round-trip',
  inMulti?.op === '=~' && inMulti.value === 'a|b' &&
  notInMulti?.op === '!~' && notInMulti.value === 'a|b' &&
  inOne?.op === '=' && inOne.value === 'a' &&
  JSON.stringify(parseMatcherValues(inMulti!)) === JSON.stringify(['a', 'b']) &&
  JSON.stringify(parseMatcherValues(notInMulti!)) === JSON.stringify(['a', 'b']),
  JSON.stringify({ inMulti, notInMulti }));

check('B2 only-this/all/clear managed semantics',
  only?.op === '=' && only.value === 'b' &&
  matcherFromValues('host', ['a', 'b', 'a'], false)?.value === 'a|b' &&
  setLabelMatcher('avg(up{host="a",status="500"})', 'host', null) === 'avg(up{status="500"})',
  String(setLabelMatcher('avg(up{host="a",status="500"})', 'host', null)));

const duplicates = duplicateLabelSet([
  { label: 'host', op: '=', value: 'a' },
  { label: 'host', op: '!=', value: 'b' },
  { label: 'service', op: '=', value: 'api' },
]);
check('B2 duplicate key detection disables only repeated label',
  duplicates.has('host') && !duplicates.has('service') && duplicates.size === 1,
  JSON.stringify([...duplicates]));

const stale = visibleResultValues(true, ['old', 'keep'], ['keep', 'new']);
const fresh = visibleResultValues(false, ['old', 'keep'], ['keep', 'new']);
check('B2 stale exclusion keeps removed related values only while refreshing',
  JSON.stringify(stale) === JSON.stringify(['old', 'keep', 'new']) &&
  JSON.stringify(fresh) === JSON.stringify(['keep', 'new']) &&
  JSON.stringify(mergeUnique(['a'], ['a', 'b'], ['c'])) === JSON.stringify(['a', 'b', 'c']),
  JSON.stringify({ stale, fresh }));

const resultValues = valuesFromResult({
  refId: 'A', state: 'done', type: 'series', scalar: null, warnings: [], error: null,
  meta: { source: 'test', seriesReturned: 2, seriesLimit: 100, dataPoints: 1, truncated: false, deduped: false, durationMs: 1 },
  series: [
    { refId: 'A', name: 'A', labels: { host: 'b' }, points: [[1, 1]] },
    { refId: 'A', name: 'A', labels: { host: 'a' }, points: [[1, 1]] },
  ],
}, 'host');
check('B2 related values merge + search + load-more slice',
  JSON.stringify(resultValues) === JSON.stringify(['a', 'b']) &&
  JSON.stringify(filterValues(['Alpha', 'beta', 'ALPINE'], 'al')) === JSON.stringify(['Alpha', 'ALPINE']) &&
  JSON.stringify(filterValues(['Alpha', 'beta'], '  ')) === JSON.stringify(['Alpha', 'beta']) &&
  visibleSlice(Array.from({ length: 25 }, (_, i) => String(i)), 10).length === 10 &&
  visibleSlice(Array.from({ length: 25 }, (_, i) => String(i)), 30).length === 25,
  JSON.stringify({ resultValues }));

if (failures > 0) throw new Error(`${failures} quickFilters selftest(s) failed`);
console.log('quickFilters selftest passed');
