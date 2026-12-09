import {z} from 'zod';
import {SEVEN_DAYS_MS} from '../history/retention.ts';
import {ToolRejection} from '../tool-response.ts';

export interface ReceiptSet {
  archive_read_ids?: string[];
  factor_read_ids?: Record<string, string[]>;
}

/** Identity and source-owned values are request-local and never serialized to the consumer. */
export interface TraversalNode {
  kind: string;
  identity: string;
  owner: string;
  value: unknown;
  guard: () => boolean;
  receipts: ReceiptSet;
}

export interface TraversalQuery {
  start_at: string;
  end_at: string;
  known_at: string;
  fields: string[];
  cursor?: string;
}

export interface TraversalStep {
  nodes?: TraversalNode[];
  evidence?: object[];
  receipts?: ReceiptSet;
  guard?: () => boolean;
  status: 'complete' | 'partial' | 'unavailable';
  next_cursor?: string | null;
}

export interface TraversalProvider<S> {
  version: number;
  roots: readonly {kind: string; field: string; open: (sources: S, reference: string) => TraversalNode | undefined}[];
  edges: readonly {from: string; relation: string; to: string; fields?: readonly string[]; follow: (sources: S, node: TraversalNode, query: TraversalQuery) => TraversalStep}[];
}

const maxDepth = 4;
const maxWork = 32;
const maxCandidates = 16;
const maxRows = 50;
const maxBytes = 48 * 1024;
const namePattern = '^[a-z][a-z0-9_.]{0,79}$';
const name = z.string().regex(new RegExp(namePattern));
const instant = z.string().max(40).datetime({offset: true});
const cutoff = instant.refine(value => Date.parse(value) <= Date.now());
const windowSchema = z.object({start_at: instant, end_at: instant, known_at: cutoff}).strict().refine(w => {
  const duration = Date.parse(w.end_at) - Date.parse(w.start_at);
  return duration > 0 && duration <= SEVEN_DAYS_MS;
});
const catalogRequest = z.object({}).strict();
const request = z.object({
  kind: name, reference: z.string().uuid(), via: z.array(name).min(1).max(maxDepth),
  window: windowSchema, fields: z.array(name).min(1).max(16).refine(fields => new Set(fields).size === fields.length),
  cursor: z.string().uuid().optional(),
}).strict();
const string = {type: 'string', pattern: namePattern};
const dateTime = {type: 'string', format: 'date-time', maxLength: 40};
const requestLayout = 'Use {kind, reference, via: [relation, ...], window: {start_at, end_at, known_at}, fields: [field, ...]}. Copy reference from the source field for kind. Supply cursor only when continuing a page.';
const argumentHelp = new Map<PropertyKey, string>([
  ['kind', 'Use the starting kind published for the source field.'],
  ['reference', 'Copy the UUID from the published source field for this starting kind.'],
  ['via', 'Supply one to four ordered relation names from the starting kind.'],
  ['window', 'Supply start_at and end_at with UTC offsets, enclosing a positive interval up to seven days, plus known_at with a UTC offset at or before now.'],
  ['fields', 'Select one to sixteen distinct field names for the final relation.'],
  ['cursor', 'Use the returned next_cursor UUID with the original request to continue.'],
]);

export const traversalTool = {
  name: 'read_related_context',
  description: `Skip traversal when existing evidence or a direct read can answer for the target. Follow named relationships when you need them to establish which evidence applies. Use {} if you need the installed starting fields, directions and selectable fields for the final relation. ${requestLayout} A plan records a request, not a journey or an arrival time. A forecast for its requested point does not identify a venue or entrance. Keep forecast revisions distinct. Inspect partial results and continue with the same query and returned cursor before claiming the latest edition or a unique answer. If coverage cannot be completed, explain consequential uncertainty. For guarded delivery, use only the returned response_context for the evidence on this page and retain the receipts for any other pages you used.`,
  inputSchema: {type: 'object', properties: {
    kind: string, reference: {type: 'string', format: 'uuid'}, via: {type: 'array', items: string, minItems: 1, maxItems: maxDepth},
    window: {type: 'object', properties: {start_at: dateTime, end_at: dateTime, known_at: {...dateTime, description: 'Knowledge cutoff at or before now.'}},
      required: ['start_at','end_at','known_at'], additionalProperties: false},
    fields: {type: 'array', description: 'Select field names declared by the final relation in the catalog.', items: string, minItems: 1, maxItems: 16, uniqueItems: true}, cursor: {type: 'string', format: 'uuid'},
  }, oneOf: [{maxProperties: 0}, {required: ['kind','reference','via','window','fields']}], additionalProperties: false},
  annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false},
};

type Status = 'complete' | 'partial' | 'unavailable' | 'empty' | 'ambiguous';
const noEvidence = (status: Status) => ({status, evidence: [], next_cursor: null});
const invalid = (message: string) => new ToolRejection('invalid_arguments', message);

// A returned page must carry every dependency. Never truncate a receipt list.
function combineReceipts(sets: ReceiptSet[]): ReceiptSet | undefined {
  const archive = new Set<string>();
  const factors = new Map<string, Set<string>>();
  for (const set of sets) {
    for (const id of set.archive_read_ids ?? []) archive.add(id);
    for (const [reader, ids] of Object.entries(set.factor_read_ids ?? {})) {
      const found = factors.get(reader) ?? new Set<string>();
      for (const id of ids) found.add(id);
      factors.set(reader, found);
    }
  }
  if (archive.size > 8 || factors.size > 8 || [...factors.values()].some(ids => ids.size > 8)) return;
  if (!archive.size && !factors.size) return;
  return {...(archive.size ? {archive_read_ids: [...archive]} : {}),
    ...(factors.size ? {factor_read_ids: Object.fromEntries([...factors].map(([key, ids]) => [key, [...ids]]))} : {})};
}

export function readRelatedContext<S>(raw: unknown, providers: readonly TraversalProvider<S>[], sources: S) {
  const supported = providers.filter(p => p.version === 1);
  const roots = supported.flatMap(p => p.roots);
  const edges = supported.flatMap(p => p.edges);
  if (raw === undefined || catalogRequest.safeParse(raw).success) {
    return {version: 1, roots: roots.map(({kind, field}) => ({kind, field})),
      edges: edges.map(({from, relation, to, fields}) => ({from, relation, to, ...(fields && {fields})}))};
  }
  const parsed = request.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues;
    if (issues.length > 1 || issues[0].code === 'unrecognized_keys') throw invalid(requestLayout);
    const [field, nested] = issues[0].path;
    if (field === 'window' && nested === 'known_at') {
      throw invalid('Supply window.known_at with a UTC offset at or before now.');
    }
    throw invalid(argumentHelp.get(field) ?? requestLayout);
  }
  const input = parsed.data;
  // Only public declarations participate here. An invalid selection receives
  // the same guidance whether the source reference is valid, expired or unknown.
  const finalEdges = edges.filter(edge => edge.relation === input.via.at(-1));
  const allowedFields = finalEdges.length === 1 ? finalEdges[0].fields : undefined;
  if (allowedFields && input.fields.some(field => !allowedFields.includes(field))) {
    throw invalid(`Select fields supported by the final relation: ${allowedFields.join(', ')}.`);
  }
  const query: TraversalQuery = {...input.window, fields: input.fields};
  let work = 0;
  const deadline = performance.now() + 1000;
  const budget = () => ++work <= maxWork && performance.now() <= deadline;
  try {
    const starts: TraversalNode[] = [];
    for (const root of roots.filter(r => r.kind === input.kind)) {
      if (!budget()) return noEvidence('partial');
      const node = root.open(sources, input.reference);
      if (node?.kind === input.kind && node.owner && combineReceipts([node.receipts]) && node.guard()) starts.push(node);
    }
    if (starts.length !== 1) return noEvidence(starts.length ? 'ambiguous' : 'unavailable');
    const root = starts[0];
    type Path = {node: TraversalNode; visited: string[]; guards: (() => boolean)[]; receipts: ReceiptSet[]};
    const key = (node: TraversalNode) => JSON.stringify([node.kind, node.identity]);
    let paths: Path[] = [{node: root, visited: [key(root)], guards: [root.guard], receipts: [root.receipts]}];
    const evidence: object[] = [];
    const checks = new Set<() => boolean>();
    const dependencies: ReceiptSet[] = [];
    let next: string | null = null;
    let partial = false;
    let evaluated = false;
    let bytes = 0;
    let candidates = 0;
    const subjects = new Set<string>();
    const nextRelations = new Set<string>();
    let unableToRead = false;
    for (const [index, relation] of input.via.entries()) {
      const last = index === input.via.length - 1;
      const following: Path[] = [];
      for (const path of paths) {
        const matches = edges.filter(edge => edge.from === path.node.kind && edge.relation === relation);
        if (input.cursor && last && (paths.length !== 1 || matches.length !== 1)) return noEvidence('unavailable');
        for (const edge of matches) {
          if (!budget()) return noEvidence('partial');
          if (!path.guards.every(check => check())) { partial = true; continue; }
          if (last) subjects.add(key(path.node));
          const step = edge.follow(sources, path.node, last && input.cursor ? {...query, cursor: input.cursor} : query);
          if (step.status === 'unavailable') { unableToRead = true; continue; }
          partial ||= step.status === 'partial';
          if (step.nodes) {
            candidates += step.nodes.length;
            if (candidates > maxCandidates) return noEvidence('partial');
          }
          if (last && step.nodes && !step.evidence) {
            if (step.nodes.some(child => child.kind === edge.to && child.owner === root.owner && child.guard()) &&
                path.guards.every(check => check()) && (!step.guard || step.guard())) {
              for (const nextEdge of edges) if (nextEdge.from === edge.to) nextRelations.add(nextEdge.relation);
            }
            continue;
          }
          if (last) {
            evaluated = true;
            if (!step.guard || !step.receipts || !combineReceipts([step.receipts]) || !step.guard()) return noEvidence('unavailable');
            for (const check of path.guards) checks.add(check);
            checks.add(step.guard);
            dependencies.push(...path.receipts, step.receipts);
            const rows = step.evidence ?? [];
            if (evidence.length + rows.length > maxRows) return noEvidence('partial');
            bytes += Buffer.byteLength(JSON.stringify(rows));
            if (bytes > maxBytes) return noEvidence('partial');
            evidence.push(...rows);
            if (step.next_cursor) {
              partial = true;
              if (paths.length === 1 && matches.length === 1) next = step.next_cursor;
            }
          } else {
            for (const child of step.nodes ?? []) {
              if (child.kind !== edge.to || child.owner !== root.owner || !child.guard()) { partial = true; continue; }
              const identity = key(child);
              if (path.visited.includes(identity)) { partial = true; continue; }
              following.push({node: child, visited: [...path.visited, identity],
                guards: [...new Set([...path.guards, ...(step.guard ? [step.guard] : []), child.guard])],
                receipts: [...path.receipts, ...(step.receipts ? [step.receipts] : []), child.receipts]});
            }
          }
        }
      }
      paths = following;
    }
    if (!evaluated && nextRelations.size) return {...noEvidence('partial'), next_relations: [...nextRelations]};
    if (!evaluated) return noEvidence(partial ? 'partial' : 'unavailable');
    for (const check of checks) if (!check()) return noEvidence('unavailable');
    const receipts = combineReceipts(dependencies);
    if (!receipts) return {...noEvidence('partial'), reason: 'receipt_budget', guidance: 'Select a narrower path or interval that accounts for every contributing read.'};
    if (performance.now() > deadline) return noEvidence('partial');
    const status: Status = subjects.size > 1 ? 'ambiguous' : partial || unableToRead ? 'partial' : evidence.length ? 'complete' : 'empty';
    return {status, evidence, ...(status === 'ambiguous' && (partial || unableToRead) ? {coverage:'partial'} : {}), next_cursor: next, response_context: {tool: 'respond_to_context', arguments: receipts}};
  } catch (error) {
    if (error instanceof ToolRejection && error.reason === 'invalid_arguments') throw invalid('Check the selected fields and time window for the final relation. Use its returned cursor only with the original request.');
    return noEvidence('unavailable');
  }
}
