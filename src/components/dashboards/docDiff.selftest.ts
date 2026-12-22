import { diffDashboardDocs, prepareSaveDoc } from './docDiff.js';

let failures = 0;
function check(name: string, condition: boolean, detail = '') {
  if (!condition) {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ' · ' + detail : ''}`);
  } else {
    console.log(`PASS  ${name}`);
  }
}

const baseline = {
  uid: 'x', title: 'Old', version: 3, pluginVersion: '10.0.0',
  __inputs: [{ name: 'DS' }], __elements: {}, __requires: [],
  time: { from: 'now-1h', to: 'now' },
  refresh: '30s',
  templating: { list: [{ name: 'env', type: 'query', current: { value: 'prod' } }] },
  panels: [{ id: 1, type: 'stat', pluginVersion: '10.0.0', _dirty: true, _draft: true, title: 'A' }],
};
const working = {
  uid: 'x', title: 'New', version: 99, pluginVersion: '11.0.0',
  __inputs: [{ name: 'DS2' }], __elements: { x: 1 }, __requires: ['y'],
  _dirty: true, _draft: true,
  time: { from: 'now-6h', to: 'now' },
  refresh: '5m',
  templating: { list: [{ name: 'env', type: 'query', current: { value: 'staging' } }] },
  panels: [{ id: 1, type: 'stat', pluginVersion: '11.0.0', _dirty: true, title: 'B' }],
};
const changes = diffDashboardDocs(baseline, working);
const paths = changes.map(change => change.path).sort();
check('D13 diff ignores pluginVersion/__inputs/__elements/__requires/version/_dirty/_draft',
  !paths.some(p => /pluginVersion|__inputs|__elements|__requires|(^|\.)version$|_dirty|_draft/.test(p)) &&
  paths.includes('title') && paths.includes('panels[0].title') && paths.includes('time.from') && paths.includes('refresh'),
  JSON.stringify(paths));

check('D13 nested panel-only transient changes produce no diff',
  diffDashboardDocs(
    { uid: 'x', title: 'T', panels: [{ id: 1, pluginVersion: '10', _dirty: true }] },
    { uid: 'x', title: 'T', panels: [{ id: 1, pluginVersion: '11', _dirty: false }] },
  ).length === 0);

const keep = prepareSaveDoc(working, baseline, { saveTimeRange: false, saveVariables: false, saveRefresh: false });
check('D13 prepareSaveDoc restores unselected time/variables/refresh from baseline',
  (keep.time as { from: string }).from === 'now-1h' && keep.refresh === '30s' &&
  (keep.templating as { list: Array<{ current: { value: string } }> }).list[0].current.value === 'prod' &&
  keep.title === 'New');

const keepAll = prepareSaveDoc(working, baseline, { saveTimeRange: true, saveVariables: true, saveRefresh: true });
check('D13 prepareSaveDoc saves selected time/variables/refresh changes',
  (keepAll.time as { from: string }).from === 'now-6h' && keepAll.refresh === '5m' &&
  (keepAll.templating as { list: Array<{ current: { value: string } }> }).list[0].current.value === 'staging');

if (failures > 0) throw new Error(`${failures} docDiff selftest(s) failed`);
console.log('docDiff selftest passed');
