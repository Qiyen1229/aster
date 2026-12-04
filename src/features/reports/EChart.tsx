/**
 * ECharts 封裝：按需引入（tree-shaking）、跟隨深淺色與主題色、自動 resize、點擊事件、
 * 進場動畫（尊重 prefers-reduced-motion）。此檔只在報表相關頁面被動態載入，不影響首屏。
 */
import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, LineChart, PieChart, SankeyChart } from 'echarts/charts';
import { GridComponent, LegendComponent, MarkLineComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsCoreOption } from 'echarts/core';
import { chartTheme, useChartTheme } from './chart-theme';

echarts.use([BarChart, LineChart, PieChart, SankeyChart, GridComponent, TooltipComponent, LegendComponent, MarkLineComponent, CanvasRenderer]);

const reduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

export function EChart({ option, height = 240, onClick, ariaLabel }: {
  option: EChartsCoreOption; height?: number; onClick?: (p: { name: string; dataIndex: number; seriesIndex: number; data: any }) => void; ariaLabel: string;
}) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const theme = useChartTheme();
  const clickRef = useRef(onClick);
  clickRef.current = onClick;

  useEffect(() => {
    if (!el.current) return;
    const c = echarts.init(el.current, undefined, { renderer: 'canvas' });
    chart.current = c;
    c.on('click', (p: any) => clickRef.current?.(p));
    const ro = new ResizeObserver(() => c.resize());
    ro.observe(el.current);
    return () => { ro.disconnect(); c.dispose(); chart.current = null; };
  }, []);

  useEffect(() => {
    const t = chartTheme();
    const rawTip = (option as { tooltip?: unknown }).tooltip;
    const tipObj = rawTip && typeof rawTip === 'object' && !Array.isArray(rawTip) ? (rawTip as Record<string, unknown>) : null;
    const mergedTip = {
      backgroundColor: t.surface,
      borderColor: t.sep,
      textStyle: { color: t.text },
      confine: true,
      ...(tipObj && 'formatter' in tipObj ? {} : { renderMode: 'richText' }),
      ...(tipObj ?? {}),
    };
    chart.current?.setOption({
      animationDuration: 700,
      animationEasing: 'cubicOut',
      textStyle: { fontFamily: t.font, color: t.text2 },
      ...option,
      animation: reduced() ? false : option.animation ?? true,
      tooltip: mergedTip,
    }, true);
  }, [option, theme]);

  return (
    <div style={{ position: 'relative', width: '100%', height }}>
      <div ref={el} style={{ width: '100%', height }} role="img" aria-label={ariaLabel} />
      {ariaLabel && <p className="sr-only">{ariaLabel}</p>}
    </div>
  );
}

export default EChart;
