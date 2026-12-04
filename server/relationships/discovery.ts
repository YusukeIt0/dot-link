import {z} from 'zod';
import {ToolRejection} from '../tool-response.ts';

/** Static vocabulary belongs to the factor. Instance identifiers never belong here. */
export interface RelationshipMapping<S> {
  version: number;
  from: string;
  relation: string;
  to: string;
  provenance: 'observation' | 'provider' | 'owner' | 'derived';
  /** Check the original read in its source, synchronously, without I/O or issuing another read. */
  authorize: (sources: S, reference: string) => boolean;
}

export interface RelationshipFactor<S> {
  tool: {name: string};
  relationships?: readonly RelationshipMapping<S>[];
}

const symbolPattern = '^[a-z][a-z0-9_.]{0,79}$';
const symbol = z.string().regex(new RegExp(symbolPattern));
const query = z.union([
  z.object({}).strict(),
  z.object({from: symbol, reference: z.string().uuid(), relation: symbol.optional()}).strict(),
]);
const vocabulary = {type: 'string', pattern: symbolPattern};
export const relationshipTool = {
  name: 'discover_related_context',
  description: 'Find a relevant next reader when the connection between sources is unclear. Use {} for public reference kinds and directional mappings. Each from path names the reader and output field holding the starting reference. Pass that path and the original identifier, optionally selecting a relation. Mappings point from that reference to the named reader; their order has no significance. A suggestion identifies a reader only. Read that source for fresh evidence with its permissions and response receipts. An unavailable or partial search cannot establish absence. Use a known direct reader immediately when it answers the question.',
  inputSchema: {type: 'object', properties: {
    from: vocabulary,
    reference: {type: 'string', format: 'uuid', description: 'Source-issued read identifier for the specified starting kind.'},
    relation: vocabulary,
  }, oneOf: [{maxProperties: 0}, {required: ['from', 'reference']}], additionalProperties: false},
  annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false},
};

type Capability = Pick<RelationshipMapping<unknown>, 'from' | 'relation' | 'to' | 'provenance'> & {reader: string};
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
      capabilities.push({from, relation, to, provenance, reader: factor.tool.name});
    }
  }
  return {version: 1, status: start && !capabilities.length ? 'unavailable' : 'complete', capabilities};
}
