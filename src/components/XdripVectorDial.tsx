import React from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { GlucoseForecast } from '../utils/glucoseForecast';
import { useResponsive } from '../utils/responsive';

interface Props {
  forecast: GlucoseForecast;
}

const FONT_MEDIUM = Platform.select({ android: 'sans-serif-medium', ios: 'System', default: undefined });
const FONT_MONO = Platform.select({ android: 'monospace', ios: 'Menlo', default: 'monospace' });
const TICKS = [-90, -45, 0, 45, 90];

export const XdripVectorDial: React.FC<Props> = ({ forecast }) => {
  const r = useResponsive();
  const isRapid = Math.abs(forecast.ratePer5Min) >= 0.5;
  const color = isRapid
    ? '#F87171'
    : forecast.ratePer5Min >= 0.1
      ? '#FBBF24'
      : forecast.ratePer5Min <= -0.1
        ? '#38BDF8'
        : '#34D399';
  const ringBg = isRapid
    ? '#2B0D14'
    : forecast.ratePer5Min >= 0.1
      ? '#271A0A'
      : forecast.ratePer5Min <= -0.1
        ? '#082334'
        : '#052E1E';
  const ringBorder = isRapid
    ? '#7F1D1D'
    : forecast.ratePer5Min >= 0.1
      ? '#78350F'
      : forecast.ratePer5Min <= -0.1
        ? '#0C4A6E'
        : '#065F46';

  const dialSize = r.dialSize;
  const center = dialSize / 2;
  const tickR = Math.round(dialSize * 0.4);
  const stemLen = Math.round(dialSize * 0.35);

  return (
    <View style={[styles.wrap, { gap: r.isCompact ? 8 : 11 }]}>
      <View style={[styles.dial, { width: dialSize, height: dialSize, borderRadius: dialSize / 2, backgroundColor: ringBg, borderColor: ringBorder }]}>
        {TICKS.map((deg) => {
          const rad = (deg * Math.PI) / 180;
          const x = center + Math.cos(rad) * tickR;
          const y = center + Math.sin(rad) * tickR;
          return (
            <View
              key={deg}
              style={[
                styles.tick,
                {
                  left: x - 2.5,
                  top: y - 1,
                  width: 5,
                  height: deg === 0 ? 2 : 1.5,
                  backgroundColor: deg === 0 ? '#64748B' : '#334155',
                  transform: [{ rotate: `${deg}deg` }],
                },
              ]}
            />
          );
        })}
        <View style={[styles.arrowWrap, { transform: [{ rotate: `${forecast.vectorAngleDeg}deg` }] }]}>
          {forecast.doubleArrow ? (
            <View style={styles.doubleGroup}>
              <View style={styles.singleArrow}>
                <View style={[styles.stem, { width: Math.max(14, stemLen - 3), backgroundColor: color }]} />
                <View style={[styles.head, { borderColor: color }]} />
              </View>
              <View style={styles.singleArrow}>
                <View style={[styles.stem, { width: Math.max(14, stemLen - 3), backgroundColor: color }]} />
                <View style={[styles.head, { borderColor: color }]} />
              </View>
            </View>
          ) : (
            <View style={styles.singleArrow}>
              <View style={[styles.stem, { width: stemLen, backgroundColor: color }]} />
              <View style={[styles.head, { borderColor: color }]} />
            </View>
          )}
        </View>
        <View style={[styles.pivot, { backgroundColor: '#070B12', borderColor: color }]} />
      </View>

      <View style={styles.info}>
        <Text maxFontSizeMultiplier={1.25} style={[styles.label, { color, fontSize: r.fs(12) }]}>{forecast.tendencyLabel}</Text>
        <Text maxFontSizeMultiplier={1.25} style={[styles.speed, { fontSize: r.fs(12) }]}>
          {forecast.ratePer5Min >= 0 ? '+' : ''}
          {forecast.ratePer5Min.toFixed(2)} ммоль/л · 5м
        </Text>
        <Text maxFontSizeMultiplier={1.2} style={[styles.angle, { fontSize: r.fs(10.5) }]}>
          {forecast.vectorAngleDeg > 0 ? '+' : ''}
          {forecast.vectorAngleDeg}° · {forecast.accelLabel}
        </Text>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', alignItems: 'center', gap: 11 },
  dial: {
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  tick: { position: 'absolute', borderRadius: 1 },
  arrowWrap: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  doubleGroup: { gap: 5, alignItems: 'center', justifyContent: 'center' },
  singleArrow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
  stem: { height: 2.5, borderRadius: 2 },
  head: {
    width: 8,
    height: 8,
    marginLeft: -6,
    borderTopWidth: 2.5,
    borderRightWidth: 2.5,
    transform: [{ rotate: '45deg' }],
    borderTopRightRadius: 1,
  },
  pivot: {
    position: 'absolute',
    width: 5,
    height: 5,
    borderRadius: 2.5,
    borderWidth: 1,
  },
  info: { gap: 2, flexShrink: 1 },
  label: { fontFamily: FONT_MEDIUM, fontSize: 12, fontWeight: '700' },
  speed: {
    fontFamily: FONT_MONO,
    fontVariant: ['tabular-nums'],
    fontSize: 12,
    fontWeight: '700',
    color: '#F8FAFC',
  },
  angle: {
    fontFamily: FONT_MONO,
    fontVariant: ['tabular-nums'],
    fontSize: 10.5,
    color: '#94A3B8',
  },
});
