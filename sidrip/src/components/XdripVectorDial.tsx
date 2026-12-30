import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { GlucoseForecast } from '../utils/glucoseForecast';

interface Props {
  forecast: GlucoseForecast;
}

export const XdripVectorDial: React.FC<Props> = ({ forecast }) => {
  const isRapid = Math.abs(forecast.ratePer5Min) >= 0.5;
  const color = isRapid
    ? '#F87171'
    : forecast.ratePer5Min >= 0.1
      ? '#FBBF24'
      : forecast.ratePer5Min <= -0.1
        ? '#38BDF8'
        : '#34D399';

  return (
    <View style={styles.wrap}>
      <View style={[styles.dial, { borderColor: color }]}>
        <View style={{ transform: [{ rotate: `${forecast.vectorAngleDeg}deg` }] }}>
          <Text style={[styles.arrow, { color }]}>
            {forecast.doubleArrow ? '⇒' : '➔'}
          </Text>
        </View>
      </View>
      <View style={styles.info}>
        <Text style={[styles.label, { color }]}>{forecast.tendencyLabel}</Text>
        <Text style={styles.speed}>
          {forecast.ratePer5Min >= 0 ? '+' : ''}
          {forecast.ratePer5Min.toFixed(2)} ммоль/л · 5м
        </Text>
        <Text style={styles.angle}>
          {forecast.vectorAngleDeg > 0 ? '+' : ''}
          {forecast.vectorAngleDeg}° · {forecast.accelLabel}
        </Text>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  dial: {
    width: 58,
    height: 58,
    borderRadius: 29,
    borderWidth: 2,
    backgroundColor: '#0F172A',
    alignItems: 'center',
    justifyContent: 'center',
  },
  arrow: { fontSize: 28, fontWeight: '800', includeFontPadding: false },
  info: { gap: 2 },
  label: { fontSize: 12, fontWeight: '700' },
  speed: { fontSize: 13, fontWeight: '700', color: '#F8FAFC' },
  angle: { fontSize: 11, color: '#94A3B8' },
});
