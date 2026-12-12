// 顶栏时间范围选择器。
//
// 对照上游做法后重做（Langfuse: react-day-picker Calendar + 预设列表 + 刷新间隔；
// SigNoz: container/TopNav/DateTimeSelectionV2 —— 预设列表 + Recently used + 自定义
// RangePicker（未来时间禁用）+ 时区）：
//   · 触发器只显示当前区间，不再是"一个像输入框的按钮"；
//   · 面板分两栏：左预设（最近 / 自然日 / 最近使用），右日历 + 时分；
//   · 点选日历区间 → 自动带出 00:00~23:59，可改时分；应用后写 ?win=<from>~<to>；
//   · 最近使用存 localStorage（最多 3 条），复用 SigNoz 的 "Recently used"。
import { useEffect, useMemo, useRef, useState } from 'react';
import { makeAbsWin, absRange, absLabel, normWin, winLabel, RANGE_OPTS, isAbsWin } from '../ui';

const RECENT_KEY = 'obs:winRecent';

type Recent = { win: string; label: string };

function readRecent(): Recent[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const arr = raw ? (JSON.parse(raw) as Recent[]) : [];
    return Array.isArray(arr) ? arr.filter(x => x && typeof x.win === 'string').slice(0, 3) : [];
  } catch { return []; }
}

function pushRecent(win: string, label: string) {
  try {
    const next = [{ win, label }, ...readRecent().filter(x => x.win !== win)].slice(0, 3);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch { /* 隐私模式忽略 */ }
}

const DAY = 86_400_000;
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const pad = (n: number) => String(n).padStart(2, '0');
/** 把用户随手输入的 9 / 930 / 9:3 / 09:30 归一成 HH:mm（不合法时原样返回，交给 apply 校验）。 */
function normalizeTime(v: string): string {
  const t = v.trim().replace(/[：.]/g, ':');
  if (!t) return '';
  const m = /^(\d{1,2})(?::?(\d{1,2}))?$/.exec(t);
  if (!m) return v;
  const h = Math.min(23, Number(m[1] ?? 0));
  const mi = Math.min(59, Number(m[2] ?? 0));
  return `${pad(h)}:${pad(mi)}`;
}
const hhmm = (ms: number) => `${pad(new Date(ms).getHours())}:${pad(new Date(ms).getMinutes())}`;

// 自然日/周/月：和 SigNoz 一样给"今天/昨天/本周"这类和业务日历对齐的档位
function naturalPresets(now = new Date()) {
  const today = startOfDay(now);
  const dow = (now.getDay() + 6) % 7; // 周一=0
  const weekStart = today - dow * DAY;
  return [
    { win: makeAbsWin(today, Date.now()), label: '今天' },
    { win: makeAbsWin(today - DAY, today - 1000), label: '昨天' },
    { win: makeAbsWin(weekStart, Date.now()), label: '本周' },
    { win: makeAbsWin(weekStart - 7 * DAY, weekStart - 1000), label: '上周' },
  ];
}

export function TimeRangePicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const [recent, setRecent] = useState<Recent[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);

  const abs = absRange(value);
  const label = isAbsWin(value) ? absLabel(value) : winLabel(value);

  // 自定义区状态
  const [view, setView] = useState(() => {
    const base = abs ? new Date(abs.from) : new Date();
    return new Date(base.getFullYear(), base.getMonth(), 1).getTime();
  });
  const [fromDay, setFromDay] = useState<number | null>(abs ? abs.from : null);
  const [toDay, setToDay] = useState<number | null>(abs ? abs.to : null);
  // 相对窗口（过去 24 小时…）不该预填 00:00：之前出现「开始=00:00、结束=--:--」的
  // 不自洽状态，用户会以为结束时间丢了。没有绝对区间时两端都留空，只显示占位。
  const [fromTime, setFromTime] = useState(abs ? hhmm(abs.from) : '');
  const [toTime, setToTime] = useState(abs ? hhmm(abs.to) : '23:59');
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!open) return;
    setRecent(readRecent());
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown, true);
    };
  }, [open]);

  const pick = (win: string, text: string) => {
    pushRecent(win, text);
    onChange(win);
    setOpen(false);
  };

  // 日历：第一下起点，第二下终点（点在起点之前则重置起点）
  const clickDay = (day: number) => {
    setErr('');
    if (fromDay == null || toDay != null) {
      setFromDay(day); setToDay(null);
      return;
    }
    if (day < fromDay) { setFromDay(day); setToDay(null); return; }
    setToDay(day);
  };

  const cells = useMemo(() => {
    const d = new Date(view);
    const first = new Date(d.getFullYear(), d.getMonth(), 1);
    const lead = (first.getDay() + 6) % 7; // 周一开头
    const days = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    const out: (number | null)[] = Array(lead).fill(null);
    for (let i = 1; i <= days; i++) out.push(new Date(d.getFullYear(), d.getMonth(), i).getTime());
    while (out.length % 7 !== 0) out.push(null);
    return out;
  }, [view]);

  const apply = () => {
    if (fromDay == null) { setErr('请先在日历里选开始日期'); return; }
    const [fh, fm] = fromTime.split(':').map(Number);
    const endDay = toDay ?? fromDay;
    const [th, tm] = (toDay != null ? toTime : '23:59').split(':').map(Number);
    const f = new Date(fromDay); f.setHours(fh || 0, fm || 0, 0, 0);
    const t = new Date(endDay); t.setHours(th || 23, tm || 59, 59, 999);
    if (t.getTime() <= f.getTime()) { setErr('结束时间必须晚于开始时间'); return; }
    if (t.getTime() - f.getTime() > 31 * DAY) { setErr('单次最多查询 31 天'); return; }
    const win = makeAbsWin(f.getTime(), t.getTime());
    // 最近使用的文案与触发器一致（都用 absLabel 的 12-01 00:00 格式），否则同一段区间两种写法
    pushRecent(win, absLabel(win));
    onChange(win);
    setOpen(false);
  };

  const monthTitle = (() => {
    const d = new Date(view);
    return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
  })();
  const todayStart = startOfDay(new Date());

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        className="timerange inline-flex h-8 items-center gap-1.5 rounded-ctl border border-line-2 bg-surface px-2.5 text-note text-t1 hover:border-line"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`时间范围：${label}`}
        title={`时间范围：${label}（点击切换）`}
        onClick={() => setOpen(o => !o)}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-t3" aria-hidden>
          <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
        </svg>
        <span className="max-w-[260px] truncate">{label}</span>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className={'text-t3 transition-transform ' + (open ? 'rotate-180' : '')} aria-hidden>
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>

      {open ? (
        <div className="timerange-menu trp" role="dialog" aria-label="选择时间范围" data-testid="timerange-menu">
          <div className="trp-left">
            {recent.length ? (
              <>
                <div className="trp-group">最近使用</div>
                {recent.map(r => (
                  <button key={r.win} type="button" className="trp-item" onClick={() => pick(r.win, r.label)}>
                    <span className="truncate">{r.label}</span>
                  </button>
                ))}
              </>
            ) : null}
            <div className="trp-group">最近</div>
            {RANGE_OPTS.map(([k, l]) => (
              <button key={k} type="button" className={'trp-item tr-chip' + (normWin(value) === k && !isAbsWin(value) ? ' on' : '')}
                onClick={() => pick(k, l)}>
                <span>{l}</span>
                {normWin(value) === k && !isAbsWin(value) ? <span className="trp-check" aria-hidden>✓</span> : null}
              </button>
            ))}
            <div className="trp-group">自然日</div>
            {naturalPresets().map(p => (
              <button key={p.label} type="button" className="trp-item" onClick={() => pick(p.win, p.label)}>
                <span>{p.label}</span>
                <span className="trp-hint">{(p.win.split('~')[0] && new Date(Number(p.win.split('~')[0])).getMonth() + 1) + '/' + new Date(Number(p.win.split('~')[0])).getDate()}</span>
              </button>
            ))}
          </div>

          <div className="trp-right">
            <div className="trp-cal-head">
              <button type="button" className="trp-nav" aria-label="上个月"
                onClick={() => setView(v => new Date(new Date(v).getFullYear(), new Date(v).getMonth() - 1, 1).getTime())}>‹</button>
              <span className="font-medium">{monthTitle}</span>
              <button type="button" className="trp-nav" aria-label="下个月"
                onClick={() => setView(v => new Date(new Date(v).getFullYear(), new Date(v).getMonth() + 1, 1).getTime())}>›</button>
            </div>
            <div className="trp-week"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>
            <div className="trp-days">
              {cells.map((day, i) => {
                if (day == null) return <span key={i} />;
                const inRange = fromDay != null && toDay != null && day > fromDay && day < toDay;
                const isEdge = day === fromDay || day === toDay;
                return (
                  <button key={i} type="button"
                    data-testid="trp-day"
                    className={'trp-day' + (inRange ? ' in' : '') + (isEdge ? ' edge' : '') + (day === todayStart ? ' today' : '')}
                    onClick={() => clickDay(day)}>
                    {new Date(day).getDate()}
                  </button>
                );
              })}
            </div>

            <div className="trp-times">
              <label>
                <span>开始</span>
                <input inputMode="numeric" maxLength={5} value={fromTime} placeholder="00:00"
                  onChange={e => { setFromTime(normalizeTime(e.target.value)); setErr(''); }} data-testid="trp-from-time" />
              </label>
              <label>
                <span>结束</span>
                <span className="trp-end">
                  <input inputMode="numeric" maxLength={5} value={toDay != null ? toTime : ''} placeholder="--:--"
                    onChange={e => { setToTime(normalizeTime(e.target.value)); setErr(''); }} data-testid="trp-to-time" />
                  <button type="button" className="trp-now" title="结束时间设为现在"
                    onClick={() => { const n = new Date(); setToTime(hhmm(n.getTime())); if (toDay == null) setToDay(startOfDay(n)); setErr(''); }}>此刻</button>
                </span>
              </label>
            </div>

            <div className="trp-foot">
              <span className="trp-tz">{err ? <span className="text-bad">{err}</span> : `本地时间 GMT${-new Date().getTimezoneOffset() / 60 >= 0 ? '+' : ''}${-new Date().getTimezoneOffset() / 60}`}</span>
              <button type="button" className="btn btn-ghost h-7 px-2" onClick={() => setOpen(false)}>取消</button>
              <button type="button" className="btn btn-primary h-7 px-3" onClick={apply} data-testid="trp-apply">应用</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
