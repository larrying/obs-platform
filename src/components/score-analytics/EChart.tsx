// ECharts 小封装：与 src/ui.tsx 的 Chart / components/logs/SeverityChart 同一套路
// （init + ResizeObserver + dispose，颜色从 CSS 变量显式读），区别只是接收完整 option：
// 分数直方图是类目轴、散点图是数值轴，现有 Chart 的 series 形状（时间序列）表达不了这两种。
// 不引新依赖，用的还是项目已有的 echarts。
import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';

/** ECharts 画在 canvas 上，读不到 CSS 变量，必须显式取（与 ui.tsx 一致）。 */
export function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

export function EChart({ option, height, testId }: {
  option: echarts.EChartsOption;
  height: number;
  testId?: string;
}) {
  // 深浅色切换由调用方负责：option 在 useMemo 里带 theme 依赖，换主题就会得到新 option
  const host = useRef<HTMLDivElement>(null);
  const inst = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    inst.current = echarts.init(el);
    const ro = new ResizeObserver(() => inst.current?.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      inst.current?.dispose();
      inst.current = null;
    };
  }, []);

  useEffect(() => {
    inst.current?.setOption(option, true);
  }, [option]);

  return <div ref={host} style={{ height, width: '100%' }} data-testid={testId} />;
}
