import { findSpaceForNewPanel, overlaps, updatePanelGrid, movePanel } from './layout.js';

let failures = 0;
function check(name: string, condition: boolean, detail = '') {
  if (!condition) {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ' · ' + detail : ''}`);
  } else {
    console.log(`PASS  ${name}`);
  }
}

const doc = (panels: Array<Record<string, unknown>>) => ({ uid: 'x', title: 'x', schemaVersion: 42, panels });

const emptySlot = findSpaceForNewPanel(doc([]));
check('C9 new-row placement is 12x8', emptySlot.x === 0 && emptySlot.y === 0 && emptySlot.w === 12 && emptySlot.h === 8, JSON.stringify(emptySlot));

const tallDoc = doc([
  { id: 1, type: 'stat', gridPos: { x: 8, y: 0, w: 16, h: 18 } },
]);
const tallSlot = findSpaceForNewPanel(tallDoc);
check('C9 existing-row extension caps height at 20', tallSlot.x === 0 && tallSlot.y === 0 && tallSlot.h === 20 && tallSlot.h <= 20, JSON.stringify(tallSlot));

const twoPanels = doc([
  { id: 1, type: 'stat', gridPos: { x: 0, y: 0, w: 12, h: 6 } },
  { id: 2, type: 'timeseries', gridPos: { x: 0, y: 6, w: 12, h: 6 } },
  { id: 3, type: 'table', gridPos: { x: 12, y: 0, w: 12, h: 6 } },
]);
const moved = movePanel(twoPanels, 'stat-1-0', 0, 3);
const panels = moved.panels as Array<Record<string, unknown>>;
const blockerPos = panels[1].gridPos as Record<string, number>;
const untouched = panels[2].gridPos as Record<string, number>;
check('C9 collision resolves with minimal downward displacement while non-overlapping panel stays',
  blockerPos.y === 9 && untouched.y === 0 && !overlaps(blockerPos as never, panels[0].gridPos as never),
  JSON.stringify(panels.map(p => p.gridPos)));

const clamped = updatePanelGrid(twoPanels, 'stat-1-0', { x: -5, y: -2, w: 99 });
const cp = (clamped.panels as Array<Record<string, unknown>>)[0].gridPos as Record<string, number>;
check('C9 grid clamp keeps coordinates within 24 columns and non-negative y',
  cp.x === 0 && cp.y === 0 && cp.w === 24, JSON.stringify(cp));

if (failures > 0) throw new Error(`${failures} layout selftest(s) failed`);
console.log('layout selftest passed');
