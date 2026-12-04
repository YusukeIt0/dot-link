import type { FactorSources } from '../http.ts';
import type { RelationshipMapping } from './discovery.ts';

const readOriginLocation = {arguments: {}, match: {origin: 'location_fix_id', result: 'context.fix_id'}} as const;

export const forecastRelationships: readonly RelationshipMapping<FactorSources>[] = [{
  version: 1, from: 'get_location_context.context.context_id', relation: 'has_forecast_reader', to: 'weather.forecast',
  provenance: 'derived',
  handoff: {arguments: {mode: 'current'}, match: {origin: 'context.fix_id', result: 'location_fix_id'}},
  authorize({locations, weather}, reference) {
    const fix = locations?.currentReadFix(reference);
    return !!fix && !!weather?.status(fix.owner).weatherEnabled;
  },
}];

export const locationRelationships: readonly RelationshipMapping<FactorSources>[] = [{
  version: 1, from: 'get_weather_context.weather_read_id', relation: 'has_location_reader', to: 'location.context',
  provenance: 'derived',
  handoff: readOriginLocation,
  authorize({weather, locations}, reference) {
    const read = weather?.responseContext(reference);
    if (!read?.owner || !read.contextId || !read.guard()) return false;
    const fix = locations?.currentReadFix(read.contextId);
    return !!fix && fix.owner === read.owner && fix.fixId === read.fixId;
  },
}, {
  version: 1, from: 'get_mobility_context.mobility_read_id', relation: 'has_location_reader', to: 'location.context',
  provenance: 'derived',
  handoff: readOriginLocation,
  authorize({locations}, reference) {
    const read = locations?.mobilityResponse(reference);
    return !!read && read.guard() && locations?.currentReadFix(read.contextId)?.fixId === read.fixId;
  },
}];
