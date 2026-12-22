import { readPanels, type DashboardPanel, type GridPos, type Raw } from './model';

export const DASHBOARD_COLUMNS = 24;
export const GRID_ROW_HEIGHT = 30;
export const GRID_GAP = 8;
export const NEW_PANEL_WIDTH = 12;
export const NEW_PANEL_HEIGHT = 8;
export const NEW_PANEL_MAX_EXTEND_HEIGHT = 20;

export interface LayoutPanel {
  pathId: string;
  type: string;
  gridPos: GridPos;
  row: boolean;
}

export function layoutPanels(doc: Raw): LayoutPanel[] {
  return readPanels(doc)
    .filter(panel => panel.gridPos.w > 0 && panel.gridPos.h > 0)
    .map(panel => ({
      pathId: panel.pathId,
      type: panel.type,
      gridPos: { ...panel.gridPos },
      row: panel.type === 'row',
    }));
}

export function findSpaceForNewPanel(
  doc: Raw,
  width = 8,
  height = 6,
  maxWidth = NEW_PANEL_WIDTH,
  maxHeight = NEW_PANEL_MAX_EXTEND_HEIGHT,
  excludePathId = '',
): GridPos {
  const occupied = layoutPanels(doc)
    .filter(panel => panel.pathId !== excludePathId && panel.type !== 'row')
    .map(panel => panel.gridPos);
  const maxY = occupied.reduce((max, p) => Math.max(max, p.y + p.h), 0);

  // Scan only existing rows for an empty slot; Grafana expands an existing
  // slot's height up to 20 rows, but a brand new row is always 12x8.
  for (let y = 0; y < maxY; y++) {
    for (let x = 0; x + width <= DASHBOARD_COLUMNS; x++) {
      const base = { x, y, w: width, h: height };
      if (!occupied.some(p => overlaps(base, p))) {
        let w = width;
        while (w < maxWidth && x + w < DASHBOARD_COLUMNS) {
          const expanded = { ...base, w: w + 1 };
          if (occupied.some(p => overlaps(expanded, p))) break;
          w++;
        }
        const heightCap = Math.max(height, maxHeight);
        let h = height;
        while (h < heightCap) {
          const expanded = { ...base, w, h: h + 1 };
          if (occupied.some(p => overlaps(expanded, p))) break;
          h++;
        }
        return { x, y, w, h };
      }
    }
  }
  return {
    x: 0,
    y: maxY,
    w: Math.min(maxWidth, DASHBOARD_COLUMNS),
    h: maxHeight === NEW_PANEL_MAX_EXTEND_HEIGHT ? NEW_PANEL_HEIGHT : Math.min(height, maxHeight),
  };
}

export function overlaps(a: GridPos, b: GridPos): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

export function clampGridPos(pos: GridPos): GridPos {
  const w = clamp(Math.round(pos.w), 1, DASHBOARD_COLUMNS);
  const h = clamp(Math.round(pos.h), 1, 100);
  const x = clamp(Math.round(pos.x), 0, DASHBOARD_COLUMNS - w);
  const y = Math.max(0, Math.round(pos.y));
  return { x, y, w, h };
}

export function panelAt(doc: Raw, pathId: string): DashboardPanel | null {
  return readPanels(doc).find(panel => panel.pathId === pathId) ?? null;
}

export function updatePanelGrid(
  doc: Raw,
  pathId: string,
  next: Partial<GridPos>,
): Raw {
  const copy = cloneDoc(doc);
  const panel = readPanels(copy).find(item => item.pathId === pathId);
  if (!panel) return doc;
  const current = panel.gridPos;
  const pos = panel.type === 'row'
    ? { x: 0, y: Math.max(0, Math.round(next.y ?? current.y)), w: DASHBOARD_COLUMNS, h: 1 }
    : clampGridPos({ ...current, ...next });
  const rawPos = { x: pos.x, y: pos.y, w: pos.w, h: pos.h };
  panel.raw.gridPos = rawPos;
  resolveCollisions(copy, pathId, pos);
  return copy;
}

export function movePanel(doc: Raw, pathId: string, dx: number, dy: number): Raw {
  const panel = panelAt(doc, pathId);
  if (!panel) return doc;
  return updatePanelGrid(doc, pathId, {
    x: panel.gridPos.x + dx,
    y: panel.gridPos.y + dy,
  });
}

export function resizePanel(doc: Raw, pathId: string, dw: number, dh: number): Raw {
  const panel = panelAt(doc, pathId);
  if (!panel || panel.type === 'row') return doc;
  return updatePanelGrid(doc, pathId, {
    w: panel.gridPos.w + dw,
    h: panel.gridPos.h + dh,
  });
}

function resolveCollisions(doc: Raw, movedPathId: string, moved: GridPos) {
  const panels = readPanels(doc)
    .filter(panel => panel.pathId !== movedPathId && panel.type !== 'row')
    .sort((a, b) => a.gridPos.y - b.gridPos.y || a.gridPos.x - b.gridPos.x);
  const placed: GridPos[] = [moved];
  for (const panel of panels) {
    const next = { ...panel.gridPos };
    for (let guard = 0; guard < 1000; guard++) {
      const blocker = placed.find(item => overlaps(next, item));
      if (!blocker) break;
      next.y = blocker.y + blocker.h;
    }
    panel.raw.gridPos = next;
    placed.push(next);
  }
}

export function nextPanelId(doc: Raw): number {
  const used = new Set(readPanels(doc).map(panel => panel.id));
  let id = 1;
  while (used.has(id)) id++;
  return id;
}

export function addPanelToDoc(
  doc: Raw,
  type: string,
  title = '',
  patch: Raw = {},
): { doc: Raw; pathIdHint: string; panelId: number } {
  const copy = cloneDoc(doc);
  const id = nextPanelId(copy);
  const gridPos = type === 'row'
    ? findSpaceForNewPanel(copy, 24, 1, 24, 1)
    : findSpaceForNewPanel(copy);
  const panel: Raw = {
    id,
    type,
    title: title || defaultPanelTitle(type),
    gridPos,
    datasource: { type: 'prometheus', uid: 'prometheus' },
    targets: [],
    fieldConfig: { defaults: {}, overrides: [] },
    options: {},
    transformations: [],
    ...patch,
  };
  const list = Array.isArray(copy.panels) ? [...copy.panels] : [];
  list.push(panel);
  copy.panels = list;
  return {
    doc: copy,
    pathIdHint: `${type}-${id}-${list.length - 1}`,
    panelId: id,
  };
}

export function duplicatePanelInDoc(doc: Raw, pathId: string): { doc: Raw; pathIdHint: string } | null {
  const source = panelAt(doc, pathId);
  if (!source) return null;
  const copy = cloneDoc(doc);
  const panelCopy = { ...source.raw };
  delete panelCopy.panels;
  const id = nextPanelId(copy);
  panelCopy.id = id;
  panelCopy.gridPos = findSpaceForNewPanel(
    copy,
    source.gridPos.w,
    source.gridPos.h,
    source.gridPos.w,
    source.gridPos.h,
  );
  panelCopy.title = `${source.title || source.type}（副本）`;
  const list = Array.isArray(copy.panels) ? [...copy.panels] : [];
  list.push(panelCopy);
  copy.panels = list;
  return { doc: copy, pathIdHint: `${source.type}-${id}-${list.length - 1}` };
}

export function deletePanelFromDoc(doc: Raw, pathId: string, deleteRowChildren = true): Raw {
  const target = panelAt(doc, pathId);
  if (!target) return doc;
  const copy = cloneDoc(doc);
  const targetId = target.id;
  const removeFrom = (items: unknown[]): unknown[] => {
    const out: unknown[] = [];
    for (const item of items) {
      const raw = item && typeof item === 'object' && !Array.isArray(item)
        ? item as Raw : null;
      if (!raw) continue;
      const id = Number(raw.id);
      if (id === targetId) {
        if (target.type === 'row' && deleteRowChildren && Array.isArray(raw.panels)) {
          continue;
        }
        if (target.type === 'row' && !deleteRowChildren && Array.isArray(raw.panels)) {
          // Promote row children to the root layout.
          out.push(...raw.panels.map(child => ({ ...(child as Raw) })));
        }
        continue;
      }
      if (Array.isArray(raw.panels)) {
        raw.panels = removeFrom(raw.panels);
      }
      out.push(raw);
    }
    return out;
  };
  copy.panels = removeFrom(Array.isArray(copy.panels) ? copy.panels : []);
  return copy;
}

export function patchPanelInDoc(doc: Raw, pathId: string, patch: Raw): Raw {
  const copy = cloneDoc(doc);
  const panel = readPanels(copy).find(item => item.pathId === pathId);
  if (!panel) return doc;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete panel.raw[key];
    else panel.raw[key] = deepClone(value);
  }
  return copy;
}

export function summarizeLayout(doc: Raw): { panels: number; rows: number; height: number } {
  const panels = readPanels(doc);
  return {
    panels: panels.filter(panel => panel.type !== 'row').length,
    rows: panels.filter(panel => panel.type === 'row').length,
    height: panels.reduce((max, panel) => Math.max(max, panel.gridPos.y + panel.gridPos.h), 0),
  };
}

export function canonicalDoc(doc: Raw): Raw {
  return {
    ...deepClone(doc),
    schemaVersion: 42,
    panels: Array.isArray(doc.panels) ? doc.panels.map((item) => normalizePanel(item)) : [],
  };
}

function normalizePanel(value: unknown): Raw {
  const panel = deepClone((value && typeof value === 'object' && !Array.isArray(value)) ? value as Raw : {});
  const grid = panel.gridPos && typeof panel.gridPos === 'object'
    ? clampGridPos(panel.gridPos as GridPos)
    : findSpaceForNewPanel({ panels: [] });
  panel.gridPos = grid;
  if (Array.isArray(panel.panels)) panel.panels = panel.panels.map(normalizePanel);
  return panel;
}

function defaultPanelTitle(type: string): string {
  const names: Record<string, string> = {
    timeseries: 'Time series',
    stat: 'Stat',
    table: 'Table',
    text: 'Text',
    gauge: 'Gauge',
    bargauge: 'Bar gauge',
    piechart: 'Pie chart',
    barchart: 'Bar chart',
    histogram: 'Histogram',
    heatmap: 'Heatmap',
    row: 'Row',
  };
  return names[type] ?? type;
}

function cloneDoc(doc: Raw): Raw {
  return JSON.parse(JSON.stringify(doc)) as Raw;
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

