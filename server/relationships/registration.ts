import type { FactorSources } from '../http.ts';
import type { RelationshipMapping } from './discovery.ts';
import type { LocationContext } from '../location.ts';

// The ordinary reader will use the current fix. A still-deliverable receipt
// from an earlier fix must not redirect a lookup to a different location.
function currentLocationOwner(locations: LocationContext | undefined, contextId: string) {
  if (!locations) return;
  const {owner} = locations.responseContext(contextId);
  if (locations.weatherAccess(owner)?.contextId === contextId) return owner;
}

export const forecastRelationships: readonly RelationshipMapping<FactorSources>[] = [{
  version: 1, from: 'get_location_context.context.context_id', relation: 'has_forecast_reader', to: 'weather.forecast',
  provenance: 'derived',
  authorize({locations, weather}, reference) {
    const owner = currentLocationOwner(locations, reference);
    return !!owner && !!weather?.status(owner).weatherEnabled;
  },
}];

export const locationRelationships: readonly RelationshipMapping<FactorSources>[] = [{
  version: 1, from: 'get_weather_context.weather_read_id', relation: 'has_location_reader', to: 'location.context',
  provenance: 'derived',
  authorize({weather, locations}, reference) {
    const read = weather?.responseContext(reference);
    if (!read?.owner || !read.contextId || !read.guard()) return false;
    return currentLocationOwner(locations, read.contextId) === read.owner;
  },
}, {
  version: 1, from: 'get_mobility_context.mobility_read_id', relation: 'has_location_reader', to: 'location.context',
  provenance: 'derived',
  authorize({locations}, reference) {
    const read = locations?.mobilityResponse(reference);
    return !!read && read.guard() && !!currentLocationOwner(locations, read.contextId);
  },
}];
