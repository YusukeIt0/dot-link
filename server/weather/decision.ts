import { createHash } from 'node:crypto';
import { weatherArchiveForecast, type WeatherEvidence, type WeatherSample } from './types.ts';

/** By default, retain absolute sample times. A relative comparison is valid only
 * when both windows came from the same verified provider edition. */
export function weatherSignature(evidence: WeatherEvidence, relativeTo?: number): string {
  const sample = (s: WeatherSample) => relativeTo === undefined ? s : {
    ...s, valid_at: Date.parse(s.valid_at) - relativeTo,
    precipitation: s.precipitation.map(p => ({...p, from: Date.parse(p.from) - relativeTo, until: Date.parse(p.until) - relativeTo})),
  };
  return createHash('sha256').update(JSON.stringify([evidence.query_point, evidence.status, evidence.updated_at,
    evidence.current && sample(evidence.current), evidence.forecast.map(sample), evidence.limitations])).digest('hex');
}

export function sameForecastAtLeadTimes(previous: WeatherEvidence | undefined, next: WeatherEvidence): boolean {
  if (!previous?.current || !next.current || previous.status !== 'ready' || next.status !== 'ready') return false;
  const edition = weatherArchiveForecast.get(next)?.edition;
  if (!edition || edition !== weatherArchiveForecast.get(previous)?.edition) return false;
  const before = Date.parse(previous.current.valid_at), after = Date.parse(next.current.valid_at);
  return after - before === 3_600_000 && weatherSignature(previous, before) === weatherSignature(next, after);
}
