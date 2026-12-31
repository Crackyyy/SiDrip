import { useMemo } from 'react';
import { PixelRatio, useWindowDimensions } from 'react-native';

export const BASE_WIDTH = 375;
export const BASE_HEIGHT = 812;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function roundPx(v: number): number {
  return PixelRatio.roundToNearestPixel(v);
}

export interface ResponsiveMetrics {
  width: number;
  height: number;
  isCompact: boolean;
  isWide: boolean;
  isTablet: boolean;
  isShort: boolean;
  contentMaxWidth: number;
  padH: number;
  cardPad: number;
  cardGap: number;
  chartH: number;
  agpH: number;
  yAxisW: number;
  dialSize: number;
  heroFontSize: number;
  sw: (size: number) => number;
  sh: (size: number) => number;
  ms: (size: number, factor?: number) => number;
  fs: (size: number, factor?: number) => number;
}

export function computeResponsiveMetrics(width: number, height: number): ResponsiveMetrics {
  const safeW = Math.max(280, width || BASE_WIDTH);
  const safeH = Math.max(480, height || BASE_HEIGHT);
  const hRatio = clamp(safeW / BASE_WIDTH, 0.82, 1.32);
  const vRatio = clamp(safeH / BASE_HEIGHT, 0.78, 1.25);

  const isCompact = safeW < 360;
  const isWide = safeW >= 412;
  const isTablet = safeW >= 600;
  const isShort = safeH < 680;

  const sw = (size: number) => roundPx(size * hRatio);
  const sh = (size: number) => roundPx(size * vRatio);
  const ms = (size: number, factor = 0.5) => roundPx(size + (size * hRatio - size) * factor);
  const fs = (size: number, factor = 0.36) => roundPx(size + (size * hRatio - size) * factor);

  const contentMaxWidth = Math.min(safeW, 680);
  const padH = isCompact ? 10 : isTablet ? 20 : ms(14, 0.45);
  const cardPad = isCompact ? 11 : ms(15, 0.4);
  const cardGap = isCompact ? 9 : ms(12, 0.4);
  const chartH = Math.round(clamp(Math.min(safeW * 0.48, safeH * 0.30), 152, 248));
  const agpH = Math.round(clamp(Math.min(safeW * 0.34, safeH * 0.22), 116, 184));
  const yAxisW = Math.round(clamp(ms(34, 0.35), 29, 40));
  const dialSize = Math.round(clamp(ms(62, 0.42), 50, 72));
  const heroFontSize = Math.round(clamp(ms(48, 0.55), 39, 58));

  return {
    width: safeW,
    height: safeH,
    isCompact,
    isWide,
    isTablet,
    isShort,
    contentMaxWidth,
    padH,
    cardPad,
    cardGap,
    chartH,
    agpH,
    yAxisW,
    dialSize,
    heroFontSize,
    sw,
    sh,
    ms,
    fs,
  };
}

export function useResponsive(): ResponsiveMetrics {
  const { width, height } = useWindowDimensions();
  return useMemo(() => computeResponsiveMetrics(width, height), [width, height]);
}
