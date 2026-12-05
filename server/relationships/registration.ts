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

type Mapping = RelationshipMapping<FactorSources>;
const homeRoots = [
  {reader:'get_switchbot_context', group:'devices[]', scope:'inventory', receipt:'response_context'},
  {reader:'get_saved_home_devices', group:'matches[].device', scope:'designation', receipt:'matches[].device.response_context'},
] as const;
export const homeDeviceRelationships: Mapping[] = homeRoots.flatMap(({reader,group,scope,receipt}): Mapping[] => {
  const origin = group+'.device_ref', from = reader+'.'+origin;
  return [{
    version:1,from,relation:'has_device_state',to:'home.device_state',provenance:'provider',
    handoff:{arguments:{},reference_argument:'device_ref',match:{origin,result:'device_ref'}},
    authorize:({switchbot},id)=>!!switchbot?.selectableDevice(id,scope,'state'),
  },{
    version:1,from,relation:'has_supported_operations',to:'home.supported_operations',provenance:'provider',
    in_result:{fields:[group+'.device_ref',group+'.name',group+'.type',group+'.operations'],
      use:'These are supported commands for this device. Inspect the original operation parameters and conditions. A capability or a saved room assignment does not authorize a command.',
      response_context:receipt},
    authorize:({switchbot},id)=>!!switchbot?.selectableDevice(id,scope,'operations'),
  }];
});
const fixFrom = 'get_location_context.context.context_id';
const mobilityFrom = 'get_mobility_context.mobility_read_id';
const weatherFrom = 'get_weather_context.weather_read_id';
const live = 'response_context';
const selected = (source:string) => 'sources.'+source+'.response_context';
const pointRoots = [
  {from:'get_location_history.entries[].point_ref', row:'entries[]', response:live},
  {from:'get_factor_history.sources.location.entries[].point_ref', row:'sources.location.entries[]', response:selected('location')},
] as const;

export const observedForecastRelationships: Mapping[] = pointRoots.map(({from,row})=>({
  version:1, from, relation:'has_forecast_at_observed_point', to:'weather.specified_forecast', provenance:'derived',
  handoff:{arguments:{mode:'observed_point'}, reference_argument:'point_ref', match:{origin:row+'.point_ref',result:'point_ref'}},
  authorize({history,weather},ref) {
    const owner=history?.historyOwner?.();
    if(!owner || !weather?.permitsOwner(owner)) return false;
    const point=history?.observedPoint?.(ref);
    return point?.owner===owner && point.guard();
  },
}));

const geographicFields=['source','release','areas','lines','landmarks','limitations'];
const geographyMeaning='Use the map provider’s feature IDs and release. Dot Link derives the spatial relation and distance from the phone fix and its accuracy. Preserve near, within-area and uncertain boundary. A mapped feature does not establish entry.';
export const geographicRelationship: Mapping = {
  version:1,from:fixFrom,relation:'has_map_context',to:'geography.references',provenance:'derived',
  in_result:{fields:['context.measured_at','context.accuracy','context.geography.status',...geographicFields.map(field=>'context.geography.'+field)],
    use:geographyMeaning,response_context:live,history_fields:{location:['position','geography']}},
  authorize:({locations},ref)=>!!locations?.currentReadFix(ref)?.geography,
};
export const retainedGeographyRelationships: Mapping[] = pointRoots.map(({from,row,response})=>({
  version:1,from,relation:'has_recorded_map_context',to:'geography.recorded_references',provenance:'derived',
  in_result:{fields:[row+'.measured_at',row+'.accuracy',row+'.geography'],use:geographyMeaning+' Use the originally recorded map release.',response_context:response,
    history_fields:{location:['position','geography']}},
  authorize({history},ref){const point=history?.observedPoint?.(ref);return !!point?.geographySelected && point.guard();},
}));

const mobilityMatch={origin:'context.fix_id',result:'location_fix_id'};
export const mobilityRelationships: Mapping[] = [{
  version:1,from:fixFrom,relation:'can_plan_walk',to:'mobility.walking',provenance:'derived',
  handoff:{arguments:{walking:true},reference_argument:'context_id',requires:{destination:'A user-provided or verified map point with latitude, longitude, source and reference. Add terrain:true when slope matters.'},match:mobilityMatch},
  authorize:({locations},ref)=>!!locations?.currentReadFix(ref)?.mobility,
},{
  version:1,from:fixFrom,relation:'can_read_endpoint_terrain',to:'mobility.endpoint_terrain',provenance:'derived',
  handoff:{arguments:{walking:false,terrain:true},reference_argument:'context_id',match:mobilityMatch},
  authorize:({locations},ref)=>!!locations?.currentReadFix(ref)?.mobility,
},{
  version:1,from:mobilityFrom,relation:'has_walking_alternatives',to:'mobility.walking_candidates',provenance:'provider',
  in_result:{fields:['requested_at','retrieved_at','origin','destination','walking.status','walking.source','walking.endpoints','walking.candidates'],
    use:'Select among the returned route candidates by index. The requested endpoints and snapped network endpoints can differ. A plan does not establish a journey.',response_context:live,history_fields:{mobility:['plan','endpoints']}},
  authorize:({locations},ref)=>{const r=locations?.mobilityResponse(ref);return !!r?.walking && r.guard();},
},{
  version:1,from:mobilityFrom,relation:'has_model_terrain',to:'mobility.modeled_terrain',provenance:'derived',
  in_result:{fields:['terrain.status','terrain.source','terrain.model','terrain.walking_candidate_index','terrain','retrieved_at'],
    use:'Match the returned candidate index for a route profile. Endpoint elevations alone describe the points. Missing or partial coverage gives no reliable whole-route slope.',response_context:live,history_fields:{mobility:['terrain','terrain_details']}},
  authorize:({locations},ref)=>{const r=locations?.mobilityResponse(ref);return !!r?.terrain && r.guard();},
}];

export const weatherSelections: Mapping[] = [{
  version:1,from:weatherFrom,relation:'has_model_forecast',to:'weather.met_forecast',provenance:'provider',
  in_result:{fields:['mode','evidence.status','evidence.source','evidence.query_point','evidence.updated_at','evidence.retrieved_at','evidence.current','evidence.forecast'],
    use:'MET forecast values apply at each valid_at for the model cell. Use the MET-only response mapping when only MET contributed.',
    response_context:live,preferred_response_context:'forecast_only_response_context',history_fields:{weather:['temperature','place']}},
  authorize:({weather},ref)=>!!weather?.materializedRead(ref,'met'),
},{
  version:1,from:weatherFrom,relation:'has_satellite_estimate',to:'weather.noaa_rain',provenance:'derived',
  in_result:{fields:['satellite_precipitation.status','satellite_precipitation.source','satellite_precipitation.coverage_start','satellite_precipitation.coverage_end',
    'satellite_precipitation.areas','satellite_precipitation.limitations'], use:'Use only the covered areas and times of the separately authorized NOAA estimate. A frame is not a forecast or evidence of personal exposure.',
    response_context:live,history_fields:{weather:['satellite_precipitation']}},
  authorize:({weather},ref)=>!!weather?.materializedRead(ref,'noaa'),
}];

function polarSelections(surface:'live'|'history'): Mapping[] {
  const prefix=surface==='live'?'':'sources.polar.';
  const records=prefix+(surface==='live'?'observations[]':'entries[]');
  const from=(surface==='live'?'get_health_context.':'get_factor_history.'+prefix)+'read_id';
  const response=prefix+live;
  const day=prefix+'phone_time_evidence.by_source_date[]';
  const clockFields=surface==='live'?[day+'.reference']:[day+'.status',day+'.utc_offset_minutes'];
  return [{
    version:1,from,relation:'has_source_date_category',to:'polar.dated_record',provenance:'provider',
    in_result:{fields:[records+'.category',records+'.source_local_date',records+'.measured_at',records+'.time_basis'],
      use:'Use the returned Polar category and source times. Day summaries can overlap the requested interval without specifying an exact UTC instant.',response_context:response},
    authorize:({health},ref)=>!!health?.materializedRead(ref,surface,'records'),
  },{
    version:1,from,relation:'has_phone_clock_reference',to:'polar.phone_clock',provenance:'derived',
    in_result:{fields:[records+'.source_local_date',prefix+'phone_time_evidence.status',day+'.source_local_date',...clockFields],
      use:'Match the Polar source date to the date in the same result. Use only a resolved phone offset. An ambiguous or absent clock cannot resolve an instant or locate exercise.',
      response_context:response},
    authorize:({health},ref)=>!!health?.materializedRead(ref,surface,'clock'),
  }];
}
export const healthRelationships=polarSelections('live');

function archivedSelection(source:'weather'|'mobility',kind:string,relation:string,to:string,fields:string[],history_fields:string[],use:string,provenance:Mapping['provenance']='provider'):Mapping {
  const page='sources.'+source;
  return {version:1,from:'get_factor_history.'+page+'.response_context.arguments.archive_read_ids[]',relation,to,provenance,
    in_result:{fields:fields.map(field=>page+'.entries[].'+field),use,response_context:selected(source),history_fields:{[source]:history_fields}},
    authorize:({archives},ref)=>!!archives?.materializedRead(ref,source,kind)};
}
export const selectiveHistoryRelationships: Mapping[]=[
  ...polarSelections('history'),retainedGeographyRelationships[1],
  archivedSelection('weather','model_forecast','has_model_forecast','weather.archived_met',
    ['kind','source','issued_at','available_at','forecast'],['temperature','place'],'Inspect model_forecast rows. Preserve validity and the edition available by the chosen known_at.'),
  archivedSelection('weather','satellite_precipitation_rate_estimate','has_satellite_estimate','weather.archived_noaa',
    ['kind','source','available_at','coverage_start','coverage_end','satellite_precipitation.areas'],['satellite_precipitation'],'Inspect satellite_precipitation_rate_estimate rows. An absent frame is unknown. Reading stored estimates uses the weather archive permission.','derived'),
  archivedSelection('mobility','plan','has_walking_alternatives','mobility.archived_plan',['requested_at','retrieved_at','plan','walking_status','steps','geometry'],['plan','endpoints'],
    'Use the originally requested plan and retained candidates; partial or missing records cannot confirm travel.'),
  archivedSelection('mobility','terrain','has_model_terrain','mobility.archived_terrain',['requested_at','terrain','terrain_details','terrain_status'],['terrain','terrain_details'],
    'Use only modeled terrain for the selected request and candidate. Endpoint-only evidence does not establish the terrain along a route.','derived'),
];
