import { useEffect, useMemo, useRef, useState } from 'react';
import { GripVertical, Maximize2 } from 'lucide-react';
import type { DashboardPanelResult } from '../../data/dashboardsApi';
import { DashboardPanelCard, type PanelActionHandlers } from './PanelRenderer';
import type { DashboardPanel, GridPos } from './model';
import { clampGridPos } from './layout';

export function DashboardGrid({
  panels,
  results,
  loading,
  slow,
  timeRange,
  variables,
  editable,
  selectedPath,
  collapsedRows,
  onSelect,
  onToggleRow,
  onLayout,
  actions,
}: {
  panels: DashboardPanel[];
  results: Record<string, DashboardPanelResult>;
  loading: boolean;
  slow: boolean;
  timeRange: { from: number; to: number };
  variables?: Record<string, string | string[]>;
  editable: boolean;
  selectedPath: string;
  collapsedRows: Set<string>;
  onSelect: (pathId: string) => void;
  onToggleRow: (pathId: string) => void;
  onLayout: (pathId: string, next: GridPos) => void;
  actions?: PanelActionHandlers;
}) {
  const gridRef = useRef<HTMLDivElement>(null);
  const [compactViewport, setCompactViewport] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const sync = () => setCompactViewport(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  const canEdit = editable && !compactViewport;

  const displayed = useMemo(() => collapseLayout(panels, collapsedRows), [panels, collapsedRows]);
  const maxBottom = displayed.reduce((max, item) => Math.max(max, item.pos.y + item.pos.h), 1);
  const gridStyle = {
    gridTemplateColumns: 'repeat(24, minmax(0, 1fr))',
    gridAutoRows: '30px',
    minHeight: Math.max(240, maxBottom * 38),
  };

  return (
    <div
      ref={gridRef}
      className={'dash-grid' + (canEdit ? ' is-edit-grid' : '')}
      data-testid="dashboard-grid"
      data-edit-mode={canEdit ? 'true' : 'false'}
      style={gridStyle}
    >
      {displayed.map(({ panel, pos, hiddenByRow }) => {
        const isRow = panel.type === 'row';
        const collapsed = collapsedRows.has(panel.pathId);
        return (
          <GridPanel
            key={panel.pathId}
            panel={panel}
            pos={pos}
            isRow={isRow}
            hidden={hiddenByRow}
            collapsed={collapsed}
            result={results[panel.pathId]}
            loading={loading}
            slow={slow}
            timeRange={timeRange}
            variables={variables}
            editable={canEdit}
            selected={selectedPath === panel.pathId}
            onSelect={() => onSelect(panel.pathId)}
            onToggleRow={() => onToggleRow(panel.pathId)}
            onLayout={next => onLayout(panel.pathId, next)}
            actions={actions}
          />
        );
      })}
    </div>
  );
}

function GridPanel({
  panel,
  pos,
  isRow,
  hidden,
  collapsed,
  result,
  loading,
  slow,
  timeRange,
  variables,
  editable,
  selected,
  onSelect,
  onToggleRow,
  onLayout,
  actions,
}: {
  panel: DashboardPanel;
  pos: GridPos;
  isRow: boolean;
  hidden: boolean;
  collapsed: boolean;
  result?: DashboardPanelResult;
  loading: boolean;
  slow: boolean;
  timeRange: { from: number; to: number };
  variables?: Record<string, string | string[]>;
  editable: boolean;
  selected: boolean;
  onSelect: () => void;
  onToggleRow: () => void;
  onLayout: (next: GridPos) => void;
  actions?: PanelActionHandlers;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<GridPos | null>(null);
  const active = preview ?? pos;
  if (hidden) return null;

  const startPointer = (
    event: React.PointerEvent<HTMLElement>,
    mode: 'move' | 'resize',
  ) => {
    if (!editable || isRow && mode === 'resize') return;
    event.preventDefault();
    event.stopPropagation();
    onSelect();
    const grid = rootRef.current?.parentElement;
    if (!grid) return;
    const rect = grid.getBoundingClientRect();
    const colWidth = rect.width / 24;
    const rowUnit = 38;
    const startX = event.clientX;
    const startY = event.clientY;
    const origin = pos;
    let latest = origin;
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const move = (ev: PointerEvent) => {
      const dx = Math.round((ev.clientX - startX) / colWidth);
      const dy = Math.round((ev.clientY - startY) / rowUnit);
      latest = mode === 'move'
        ? clampGridPos({ ...origin, x: origin.x + dx, y: Math.max(0, origin.y + dy) })
        : clampGridPos({
          ...origin,
          w: Math.max(1, Math.min(24 - origin.x, origin.w + dx)),
          h: Math.max(1, origin.h + dy),
        });
      if (isRow) latest = { x: 0, y: Math.max(0, latest.y), w: 24, h: 1 };
      setPreview(latest);
    };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      setPreview(null);
      if (latest.x !== origin.x || latest.y !== origin.y || latest.w !== origin.w || latest.h !== origin.h) {
        onLayout(latest);
      }
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!editable || !selected) return;
    const target = event.target as HTMLElement;
    if (target.matches('input,textarea,select,[contenteditable="true"]')) return;
    if (!event.key.startsWith('Arrow')) return;
    event.preventDefault();
    event.stopPropagation();
    let next = { ...pos };
    const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    const vertical = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (event.shiftKey) {
      next = clampGridPos({
        ...next,
        w: Math.max(1, Math.min(24 - next.x, next.w + delta)),
        h: Math.max(1, next.h + vertical),
      });
    } else {
      next = clampGridPos({ ...next, x: next.x + delta, y: Math.max(0, next.y + vertical) });
    }
    if (isRow) next = { x: 0, y: Math.max(0, next.y), w: 24, h: 1 };
    onLayout(next);
  };

  return (
    <div
      ref={rootRef}
      className={
        'dash-grid-item' +
        (selected ? ' is-selected' : '') +
        (preview ? ' is-dragging' : '') +
        (isRow ? ' is-row-item' : '')
      }
      data-panel-path={panel.pathId}
      data-grid-x={active.x}
      data-grid-y={active.y}
      data-grid-w={active.w}
      data-grid-h={active.h}
      tabIndex={editable ? 0 : -1}
      onKeyDown={onKeyDown}
      onPointerDown={onSelect}
      style={{
        gridColumn: `${active.x + 1} / span ${active.w}`,
        gridRow: `${active.y + 1} / span ${active.h}`,
        zIndex: preview ? 20 : selected && editable ? 8 : undefined,
      }}
    >
      <DashboardPanelCard
        panel={panel}
        result={result}
        loading={loading}
        slow={slow}
        timeRange={timeRange}
        variables={variables}
        actions={{
          ...actions,
          editable,
          collapsed,
          selected,
          onToggleRow,
          onSelect: () => onSelect(),
        }}
      />
      {editable ? (
        <>
          <button
            type="button"
            className="dash-grid-drag"
            title={isRow ? '拖动行（方向键移动）' : '拖动面板（方向键移动，Shift+方向键缩放）'}
            aria-label="拖动面板"
            onPointerDown={e => startPointer(e, 'move')}
          >
            <GripVertical size={13} />
          </button>
          {!isRow ? (
            <button
              type="button"
              className="dash-grid-resize"
              title="调整面板尺寸（Shift+方向键）"
              aria-label="调整面板尺寸"
              onPointerDown={e => startPointer(e, 'resize')}
            >
              <Maximize2 size={11} />
            </button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function collapseLayout(
  panels: DashboardPanel[],
  collapsedRows: Set<string>,
): Array<{ panel: DashboardPanel; pos: GridPos; hiddenByRow: boolean }> {
  const rowBounds = panels
    .filter(panel => panel.type === 'row' && collapsedRows.has(panel.pathId))
    .map(panel => {
      const children = panels.filter(child => child.pathId.startsWith(panel.pathId + '/'));
      const bottom = children.reduce((max, child) => Math.max(max, child.gridPos.y + child.gridPos.h), panel.gridPos.y + 1);
      return { path: panel.pathId, y: panel.gridPos.y + 1, height: Math.max(0, bottom - (panel.gridPos.y + 1)) };
    })
    .filter(item => item.height > 0);

  return panels.map(panel => {
    const hiddenByRow = rowBounds.some(row => panel.pathId.startsWith(row.path + '/'));
    const reduction = rowBounds
      .filter(row => panel.gridPos.y >= row.y + row.height)
      .reduce((sum, row) => sum + row.height, 0);
    return {
      panel,
      hiddenByRow,
      pos: {
        ...panel.gridPos,
        y: Math.max(0, panel.gridPos.y - reduction),
      },
    };
  });
}

