import {z} from 'zod';
import {ToolRejection} from '../tool-response.ts';

/** Static vocabulary belongs to the factor. Instance identifiers never belong here. */
export interface RelationshipMapping<S> {
  version: number;
  from: string;
  relation: string;
  to: string;
  provenance: 'observation' | 'provider' | 'owner' | 'derived';
  /** Static call instructions and output fields for verifying both reads concern the same subject. */
  handoff?: {
    arguments: Readonly<Record<string, string | boolean>>;
    reference_argument?: string;
    requires?: Readonly<Record<string, string>>;
    match: {origin: string; result: string};
  };
  /** Evidence already in the originating response. Paths and field names are public vocabulary. */
  in_result?: {
    fields: readonly string[];
    use: string;
    response_context: string;
    preferred_response_context?: string;
    history_fields?: Readonly<Record<string, readonly string[]>>;
  };
  /** Check the original read synchronously, without provider requests or issuing another evidence read. */
  authorize: (sources: S, reference: string) => boolean;
}

export interface RelationshipFactor<S> {
  tool: {name: string};
  relationships?: readonly RelationshipMapping<S>[];
}

const symbolPattern = '^[a-z][a-z0-9_.]{0,79}$';
const fieldPattern = '^[a-z](?:[a-z0-9_.]|\\[\\])*$';
const fieldPath = z.string().max(96).regex(new RegExp(fieldPattern));
const symbol = z.string().regex(new RegExp(symbolPattern));
const query = z.union([
  z.object({}).strict(),
  z.object({from: fieldPath, reference: z.string().uuid(), relation: symbol.optional()}).strict(),
]);
const vocabulary = {type: 'string', pattern: symbolPattern};
export const relationshipTool = {
  name: 'discover_related_context',
  description: 'Use the evidence you already have when it answers the question. If a known reader can answer for the target, call it directly. Use discovery when you need to find a connection between sources. Use {} if you need the public mappings. Each from path names the reader and field holding a starting reference. Pass that path and its original identifier to check applicable readers. Complete means the lookup finished. Order implies no ranking. For a handoff, call the suggested reader with handoff.arguments and compare the fields named by match.origin on the original read and match.result on the new read. Use the connection only when both are present and equal. When scoped, reference_argument is already filled with your original reference. Supply any listed requires only from the person’s request or verified evidence. For in_result, inspect those fields on the original result without another reader call. Its status and missing fields describe availability. Keep the indicated response_context for answers, using preferred_response_context when present. For a separate historical period use only relevant fields from history_fields as get_factor_history.fields and supply start_at and end_at. Current-location mappings require the same current fix and cannot identify a historical place. Obtain evidence and response receipts from ordinary reads. Partial or unavailable results cannot establish absence.',
  inputSchema: {type: 'object', properties: {
    from: {type: 'string', pattern: fieldPattern, maxLength: 96},
    reference: {type: 'string', format: 'uuid', description: 'Source-issued read identifier for the specified starting kind.'},
    relation: vocabulary,
  }, oneOf: [{maxProperties: 0}, {required: ['from', 'reference']}], additionalProperties: false},
  annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false},
};

type Capability = Pick<RelationshipMapping<unknown>, 'from' | 'relation' | 'to' | 'provenance' | 'handoff' | 'in_result'> & {reader: string};
const mappingLimit = 32;

export function discoverRelationships<S>(raw: unknown, factors: readonly RelationshipFactor<S>[], sources: S) {
  const parsed = query.safeParse(raw === undefined ? {} : raw);
  if (!parsed.success) throw new ToolRejection('invalid_arguments', 'Use {} for the catalog or supply a starting kind and its original read reference.');
  const start = 'reference' in parsed.data ? parsed.data : undefined;
  const capabilities: Capability[] = [];
  let evaluated = 0;
  for (const factor of factors) {
    for (const mapping of factor.relationships ?? []) {
      if (mapping.version !== 1) continue;
      if (start && (mapping.from !== start.from || (start.relation && mapping.relation !== start.relation))) continue;
      if (evaluated === mappingLimit) return {version: 1, status: 'partial', capabilities};
      evaluated++;
      if (start) {
        // Missing, expired, unknown and inaccessible references have identical public results.
        try {
          if (mapping.authorize(sources, start.reference) !== true) continue;
        } catch {
          continue;
        }
      }
      const {from, relation, to, provenance} = mapping;
      const handoff = mapping.handoff;
      const scoped = handoff?.reference_argument && start
        ? {...handoff, arguments: {...handoff.arguments, [handoff.reference_argument]: start.reference}} : handoff;
      capabilities.push({from, relation, to, provenance, reader: factor.tool.name,
        ...(scoped ? {handoff: scoped} : {}), ...(mapping.in_result ? {in_result: mapping.in_result} : {})});
    }
  }
  return {version: 1, status: start && !capabilities.length ? 'unavailable' : 'complete', capabilities};
}
