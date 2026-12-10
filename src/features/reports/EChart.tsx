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

function enhanceSeriesAnimation(series: unknown, allowAnimation: boolean): unknown {
  if (!allowAnimation || !Array.isArray(series)) return series;
  return series.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    const item = raw as Record<string, unknown>;
    if (item.type === 'pie') {
      return {
        animationType: 'expansion',
        animationTypeUpdate: 'transition',
        animationDelay: 80,
        animationDuration: 780,
        animationEasing: 'cubicOut',
        ...item,
      };
    }
    if (item.type === 'line') {
      return {
        animationDelay: 120,
        animationDuration: 900,
        animationEasing: 'cubicInOut',
        ...item,
      };
    }
    if (item.type === 'bar') {
      return {
        animationDelay: (idx: number) => Math.min(idx * 22, 320),
        animationDuration: 650,
        animationEasing: 'cubicOut',
        ...item,
      };
    }
    return item;
  });
}

export function EChart({ option, height = 240, onClick, ariaLabel }: {
  option: EChartsCoreOption; height?: number; onClick?: (p: { name: string; dataIndex: number; seriesIndex: number; data: any }) => void; ariaLabel: string;
}) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const theme = useChartTheme();
  const clickRef = useRef(onClick);
  clickRef.current = onClick;

  useEffect(() => {
    const node = el.current;
    if (!node) return;
    const c = echarts.init(node, undefined, { renderer: 'canvas' });
    chart.current = c;
    c.on('click', (p: any) => clickRef.current?.(p));
    let lastW = node.clientWidth;
    let lastH = node.clientHeight;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      const w = rect ? Math.round(rect.width) : node.clientWidth;
      const h = rect ? Math.round(rect.height) : node.clientHeight;
      if (w === lastW && h === lastH) return;
      lastW = w;
      lastH = h;
      c.resize();
    });
    ro.observe(node);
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
    const allowAnim = reduced() ? false : option.animation !== false;
    const rawSeries = (option as { series?: unknown }).series;
    const enhancedSeries = enhanceSeriesAnimation(rawSeries, allowAnim);
    chart.current?.setOption({
      animationDuration: 700,
      animationEasing: 'cubicOut',
      textStyle: { fontFamily: t.font, color: t.text2 },
      ...option,
      ...(enhancedSeries !== undefined ? { series: enhancedSeries } : {}),
      animation: allowAnim,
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
