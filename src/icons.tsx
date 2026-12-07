// 统一图标：16px 线性 SVG（stroke 1.5, currentColor）。不用字符——Linux 下会渲染成豆腐块。
type P = { size?: number; className?: string };
const wrap = (d: React.ReactNode, p: P = {}) => (
  <svg width={p.size ?? 16} height={p.size ?? 16} viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round"
    className={p.className} aria-hidden="true" style={{ flex: `0 0 ${p.size ?? 16}px` }}>{d}</svg>
);
export const IcSearch = (p: P = {}) => wrap(<><circle cx="7" cy="7" r="4.2" /><path d="M10.2 10.2 13.5 13.5" /></>, p);
export const IcClock = (p: P = {}) => wrap(<><circle cx="8" cy="8" r="5.6" /><path d="M8 4.8V8l2.2 1.4" /></>, p);
export const IcViews = (p: P = {}) => wrap(<><rect x="2.2" y="3" width="7" height="7" rx="1.2" /><path d="M6.8 12.8h7v-7" /></>, p);
export const IcGear = (p: P = {}) => wrap(<><circle cx="8" cy="8" r="2" /><path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1" /></>, p);
export const IcCommand = (p: P = {}) => wrap(<><path d="M5.5 5.5h5v5h-5z" /><path d="M5.5 5.5H4a1.5 1.5 0 1 1 1.5-1.5zM10.5 5.5H12A1.5 1.5 0 1 0 10.5 4zM5.5 10.5H4A1.5 1.5 0 1 0 5.5 12zM10.5 10.5H12A1.5 1.5 0 1 1 10.5 12z" /></>, p);
export const IcChevron = (p: P = {}) => wrap(<path d="M4 6.5 8 10.2 12 6.5" />, p);
export const IcShare = (p: P = {}) => wrap(<><circle cx="12" cy="3.5" r="1.8" /><circle cx="4" cy="8" r="1.8" /><circle cx="12" cy="12.5" r="1.8" /><path d="M5.6 7.1 10.4 4.4M5.6 8.9l4.8 2.7" /></>, p);
export const IcExternal = (p: P = {}) => wrap(<><path d="M9.5 2.5h4v4" /><path d="M13.5 2.5 7.8 8.2" /><path d="M11.5 9.5v3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3" /></>, p);
export const IcClose = (p: P = {}) => wrap(<path d="M4 4l8 8M12 4l-8 8" />, p);
export const IcSort = (p: P = {}) => wrap(<><path d="M5 6.2 8 3.2l3 3" /><path d="M5 9.8 8 12.8l3-3" /></>, p);
export const IcMenu = (p: P = {}) => wrap(<><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" /></>, p);
export const IcLayers = (p: P = {}) => wrap(<><path d="M8 2.2 13.6 5 8 7.8 2.4 5z" /><path d="M2.4 8 8 10.8 13.6 8" /></>, p);
export const IcGrid = (p: P = {}) => wrap(<><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="9" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="2.5" y="9" width="4.5" height="4.5" rx="1" /><rect x="9" y="9" width="4.5" height="4.5" rx="1" /></>, p);
export const IcMoon = (p: P = {}) => wrap(<path d="M13.4 9.6A5.8 5.8 0 0 1 6.4 2.6a5.8 5.8 0 1 0 7 7z" />, p);
export const IcSun = (p: P = {}) => wrap(<><circle cx="8" cy="8" r="3.1" /><path d="M8 1.4v1.6M8 13v1.6M1.4 8h1.6M13 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" /></>, p);

export const IcHelp = (p: P = {}) => wrap(<><circle cx="8" cy="8" r="6.2" /><path d="M6.2 6.4a1.9 1.9 0 1 1 2.6 1.8c-.5.2-.8.7-.8 1.2v.3" /><circle cx="8" cy="11.9" r=".7" fill="currentColor" stroke="none" /></>, p);
