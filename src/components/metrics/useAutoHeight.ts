// 图表高度：Chart 只接受固定像素 height（它按 height 算 grid 与图例留白，
// 见 src/ui.tsx 的 compact/gridBottom），所以外层不能只写 flex:1 ——
// 必须量出容器内容盒的高度再回填，否则 x 轴刻度和图例会被裁掉。
//
// 用回调 ref 而不是 useRef：结果区在空态/骨架/图表之间切换，图表容器是条件渲染的，
// useRef + useEffect 只会在首次挂载时拿到 null。卸载时 React 会用 null 调这个 ref，
// 观察者在那里断开，所以这里不需要再写一遍 effect 清理。
import { useCallback, useRef, useState } from 'react';

/** 返回容器 ref 与它的内容高度（px）；容器不在 DOM 里时高度为 0。 */
export function useAutoHeight() {
  const [height, setHeight] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);

  const ref = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    if (!el) {
      setHeight(0);
      return;
    }
    const ro = new ResizeObserver(entries => {
      setHeight(Math.round(entries[0].contentRect.height));
    });
    ro.observe(el);
    observer.current = ro;
  }, []);

  return { ref, height };
}
