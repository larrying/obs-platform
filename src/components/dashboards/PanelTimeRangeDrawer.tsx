import { useEffect, useMemo, useState } from 'react';
import { Clock3, X } from 'lucide-react';
import { asRecord, asString, type DashboardPanel, type Raw } from './model';
import { panelTimeSummary, resolvePanelTime } from './timeRange';

const RELATIVE_PRESETS = ['', '15m', '1h', '6h', '24h', '7d'];
const SHIFT_PRESETS = ['', '15m', '1h', '6h', '1d', '7d', '-1h'];
const COMPARE_PRESETS = ['', 'previous', '1h', '1d', '7d'];

export function PanelTimeRangeDrawer({
  panel,
  parentRange,
  parentRelative,
  onApply,
  onClose,
}: {
  panel: DashboardPanel;
  parentRange: { from: number; to: number };
  parentRelative: boolean;
  onApply: (patch: Raw) => void;
  onClose: () => void;
}) {
  const comparison = asRecord(panel.raw.timeCompare);
  const [timeFrom, setTimeFrom] = useState(asString(panel.raw.timeFrom));
  const [timeShift, setTimeShift] = useState(asString(panel.raw.timeShift));
  const [compareWith, setCompareWith] = useState(
    asString(panel.raw.compareWith) || asString(comparison.compareWith),
  );
  const [colorMode, setColorMode] = useState(asString(comparison.colorMode) || 'standard');
  const [zoomBehavior, setZoomBehavior] = useState(asString(panel.raw.zoomBehavior) || 'panel_and_dashboard');
  const [hideTimeOverride, setHideTimeOverride] = useState(panel.raw.hideTimeOverride === true);

  const draft = useMemo(() => ({
    ...panel.raw,
    timeFrom,
    timeShift,
    compareWith,
    zoomBehavior,
    hideTimeOverride,
    timeCompare: { compareWith, colorMode },
  }), [panel.raw, timeFrom, timeShift, compareWith, colorMode, zoomBehavior, hideTimeOverride]);
  const timing = useMemo(
    () => resolvePanelTime(draft, parentRange, parentRelative),
    [draft, parentRange, parentRelative],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const apply = () => {
    onApply({
      timeFrom: timeFrom.trim() || undefined,
      timeShift: timeShift.trim() || undefined,
      compareWith: compareWith.trim() || undefined,
      zoomBehavior,
      hideTimeOverride,
      timeCompare: {
        ...comparison,
        compareWith: compareWith.trim() || undefined,
        colorMode,
      },
    });
  };

  return (
    <div className="dash-time-layer" role="dialog" aria-modal="true" aria-label="Panel time range">
      <button type="button" className="dash-time-mask" onClick={onClose} aria-label="关闭时间设置" />
      <aside className="dash-time-drawer" data-testid="panel-time-range-drawer">
        <header>
          <Clock3 size={15} />
          <div>
            <strong>Panel time settings</strong>
            <span>{panel.title || panel.type}</span>
          </div>
          <button type="button" className="explore-icon-btn" onClick={onClose} aria-label="关闭">
            <X size={16} />
          </button>
        </header>
        <div className="dash-time-body">
          <section>
            <h3>Time range</h3>
            <div className="dash-time-grid">
              <label>
                <span>Relative time from</span>
                <select value={RELATIVE_PRESETS.includes(timeFrom) ? timeFrom : '__custom'} onChange={e => {
                  if (e.target.value !== '__custom') setTimeFrom(e.target.value);
                }}>
                  {RELATIVE_PRESETS.map(value => (
                    <option value={value === '' ? '' : value} key={value}>{value || '跟随 Dashboard'}</option>
                  ))}
                  <option value="__custom">自定义</option>
                </select>
              </label>
              <label>
                <span>Custom</span>
                <input value={timeFrom} onChange={e => setTimeFrom(e.target.value)} placeholder="1h / 90m / 7d" />
              </label>
              <label>
                <span>Time shift</span>
                <select value={SHIFT_PRESETS.includes(timeShift) ? timeShift : '__custom'} onChange={e => {
                  if (e.target.value !== '__custom') setTimeShift(e.target.value);
                }}>
                  {SHIFT_PRESETS.map(value => (
                    <option value={value} key={value}>{value || '不偏移'}</option>
                  ))}
                  <option value="__custom">自定义</option>
                </select>
              </label>
              <label>
                <span>Custom shift</span>
                <input value={timeShift} onChange={e => setTimeShift(e.target.value)} placeholder="1d / 30m / -1h" />
              </label>
            </div>
            <label className="dash-time-check">
              <input
                type="checkbox"
                checked={hideTimeOverride}
                onChange={e => setHideTimeOverride(e.target.checked)}
              />
              <span>隐藏面板时间覆盖徽标</span>
            </label>
          </section>

          <section>
            <h3>Compare</h3>
            <div className="dash-time-grid">
              <label>
                <span>Compare with</span>
                <select value={COMPARE_PRESETS.includes(compareWith) ? compareWith : '__custom'} onChange={e => {
                  if (e.target.value !== '__custom') setCompareWith(e.target.value);
                }}>
                  {COMPARE_PRESETS.map(value => (
                    <option value={value} key={value}>
                      {value === '' ? '关闭' : value === 'previous' ? '此前同一周期' : value}
                    </option>
                  ))}
                  <option value="__custom">自定义</option>
                </select>
              </label>
              <label>
                <span>Custom offset</span>
                <input value={compareWith} onChange={e => setCompareWith(e.target.value)} placeholder="previous / 1d" />
              </label>
              <label>
                <span>Color mode</span>
                <select value={colorMode} onChange={e => setColorMode(e.target.value)}>
                  <option value="standard">Standard</option>
                  <option value="inverted">Inverted</option>
                  <option value="same-as-value">Same as value</option>
                </select>
              </label>
            </div>
          </section>

          <section>
            <h3>Zoom behavior</h3>
            <select value={zoomBehavior} onChange={e => setZoomBehavior(e.target.value)}>
              <option value="panel_and_dashboard">Panel and Dashboard</option>
              <option value="dashboard">Dashboard only</option>
              <option value="panel">Panel only</option>
            </select>
          </section>

          <section className="dash-time-preview">
            <h3>Effective preview</h3>
            <strong>{panelTimeSummary(timing)}</strong>
            <code>
              {new Date(timing.from).toLocaleString('zh-CN', { hour12: false })}
              {' → '}
              {new Date(timing.to).toLocaleString('zh-CN', { hour12: false })}
            </code>
            {timing.compare ? (
              <code>
                Compare: {new Date(timing.compareFrom!).toLocaleString('zh-CN', { hour12: false })}
                {' → '}
                {new Date(timing.compareTo!).toLocaleString('zh-CN', { hour12: false })}
              </code>
            ) : null}
            {timing.warnings.map(warning => (
              <div className="dash-time-warning" key={warning}>{warning}</div>
            ))}
          </section>
        </div>
        <footer>
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="button" className="btn btn-primary" onClick={apply} data-testid="panel-time-apply">
            应用
          </button>
        </footer>
      </aside>
    </div>
  );
}
