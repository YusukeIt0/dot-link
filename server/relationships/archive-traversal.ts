import { z } from 'zod';
import { environmentFields } from '../history/environment-fields.ts';
import type { FactorSources } from '../http.ts';
import type { TraversalProvider } from './traversal.ts';

const point = z.object({latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180)});
const taggedPoint = point.extend({point_tag: z.string().regex(/^[a-f0-9]{32}$/).optional()});
const unavailable = {status: 'unavailable'} as const;

/** A requested point can locate applicable model evidence. It does not identify an entrance or prove a journey. */
export const archiveTraversal: TraversalProvider<FactorSources> = {
  version: 1,
  roots: [{
    kind: 'archived_plan', field: 'get_factor_history.sources.mobility.entries[].plan_ref',
    open({archives}, reference) {
      const plan = archives?.planDestination(reference);
      if (!plan) return;
      return {kind: 'archived_plan', identity: reference, owner: plan.owner,
        value: {latitude: plan.latitude, longitude: plan.longitude}, guard: plan.guard,
        receipts: {archive_read_ids: [plan.receiptId]}};
    },
  }],
  edges: [{
    from: 'archived_plan', relation: 'requested_destination', to: 'requested_point',
    follow(_sources, plan) {
      const destination = point.safeParse(plan.value);
      if (!destination.success) return unavailable;
      const {latitude, longitude} = destination.data;
      // Equal requested coordinates represent one forecast point, including across plans.
      // They cannot establish that two entrances or two physical places are identical.
      const identity = JSON.stringify([latitude, longitude]);
      return {status: 'complete', nodes: [{...plan, kind: 'requested_point', identity, value: destination.data}]};
    },
  }, {
    from: 'requested_point', relation: 'forecast_at', to: 'archived_forecast', fields: environmentFields.weather,
    follow({archives}, node, query) {
      const destination = taggedPoint.safeParse(node.value);
      if (!archives || !destination.success) return unavailable;
      const {start_at, end_at, known_at, fields, cursor} = query;
      const page = archives.forecastsForDestination(destination.data, node.owner, {start_at, end_at, known_at}, fields, cursor);
      if (page.status === 'unavailable' || !page.receiptIds.length) return unavailable;
      const reads = page.receiptIds.map(id => archives.responseContext(id));
      const guard = () => reads.every(receipt => receipt?.owner === node.owner && receipt.guard());
      const tag = destination.data.point_tag;
      const evidence = tag ? page.entries.map(row => ({...row, applies_to_point:tag})) : page.entries;
      return {status: page.status === 'partial' || page.next_cursor ? 'partial' : 'complete',
        evidence, next_cursor: page.next_cursor, guard,
        receipts: {archive_read_ids: page.receiptIds}};
    },
  }],
};
