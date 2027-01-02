import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { validByteRange } from "@party-stack/ontology-spec";
import { planTemporalQuery, validateQueryDocument } from "@party-stack/ontology-spec/query/ir";
import { hasBlobBytes } from "@party-stack/ontology-storage/blobs";
import { Effect, Exit, Scope, Stream } from "effect";
import type { ReplicaAttachments } from "./service.js";
import type { LiveQueryBatch } from "@party-stack/ontology-backend/query";
import type { ByteRange, OntologyIR, QueryDocument, QuerySelection } from "@party-stack/ontology-spec";
import type { attachment } from "@party-stack/ontology-spec/values";
import type { BlobStorageService } from "@party-stack/ontology-storage/blobs";

export type Request = { source?: string; attachment: attachment; range?: ByteRange };
type Row = Record<string, unknown>;
type Members<T> = Map<string, Map<string | number | null, T>>;
type Field = { name: string; children?: Fields; sliced?: boolean; source?: string };
type Fields = Map<string, Field>;

const invalid = (message: string) =>
    new BackendError({ operation: "query.ensureContent", kind: "InvalidRequest", message, retryable: false });

function hasContent(items: readonly QuerySelection[]): boolean {
    return items.some((item) =>
        item.kind === "field"
            ? item.value.ensureContent
            : item.kind === "sub"
              ? hasContent(item.value.query.select)
              : item.value.branches.some((b) => hasContent(b.select)) || hasContent(item.value.else ?? [])
    );
}

/** Follow only selected fields. In particular, never look for handle-shaped
 * objects inside arbitrary user values. A conditional can use the same output
 * name in two arms with different demand. Give the marked arm a private alias
 * and restore it at delivery, so the provider's branch decision is definitive. */
export function planContent(
    ir: OntologyIR,
    document: QueryDocument,
    pin = false,
    sources?: Readonly<Record<string, OntologyIR>>
) {
    if (!hasContent(document.select)) return;
    const resolved = pin ? document : (planTemporalQuery(document)?.snapshot(0) ?? document);
    const issues = validateQueryDocument(ir, resolved, { mode: pin ? "pin" : "projection", sources });
    if (issues.length) throw invalid(issues[0]!.message);
    const names = new Set<string>();
    function reserve(items: readonly QuerySelection[]) {
        for (const item of items) {
            if (item.kind === "selectCase") {
                for (const branch of item.value.branches) reserve(branch.select);
                reserve(item.value.else ?? []);
            } else {
                names.add(item.value.name);
                if (item.kind === "sub") reserve(item.value.query.select);
            }
        }
    }
    reserve(document.select);
    let counter = 0;
    function compile(
        items: QuerySelection[],
        fields: Fields,
        scope: Map<string, string | undefined>,
        conditional = false
    ): QuerySelection[] {
        return items.map((item) => {
            if (item.kind === "selectCase")
                return {
                    ...item,
                    value: {
                        branches: item.value.branches.map((b) => ({
                            ...b,
                            select: compile(b.select, fields, scope, true),
                        })),
                        ...(item.value.else ? { else: compile(item.value.else, fields, scope, true) } : {}),
                    },
                };
            if (item.kind === "field" && !item.value.ensureContent) return item;
            const name = item.value.name;
            let key = name;
            if (conditional) {
                do {
                    key = "~content" + counter++;
                } while (names.has(key));
            }
            if (item.kind === "sub") {
                const children: Fields = new Map();
                const { source, binding } = item.value.query.from;
                const target = source.related?.source;
                const origin =
                    target?.kind === "localReference" ? scope.get(target.value.name) : source.ontology;
                const select = compile(
                    item.value.query.select,
                    children,
                    new Map(scope).set(binding, origin)
                );
                if (!children.size) return item;
                fields.set(key, { name, children });
                return {
                    ...item,
                    value: { ...item.value, name: key, query: { ...item.value.query, select } },
                };
            }
            const expression = item.value.expression;
            let source: string | undefined;
            if (sources) {
                // A handle's ID can exist in more than one replica. Select the
                // store from the query binding, never from response bytes.
                let file =
                    expression.kind === "struct"
                        ? expression.value.fields.find((f) => f.name === "attachment")?.value
                        : expression;
                while (file?.kind === "getAt") file = file.value.source;
                if (file?.kind !== "localReference" || !scope.has(file.value.name))
                    throw invalid("Content across replicas must select an attachment property.");
                source = scope.get(file.value.name);
            }
            fields.set(key, { name, sliced: expression.kind === "struct", source });
            return conditional ? { ...item, value: { ...item.value, name: key } } : item;
        });
    }
    const roots: Fields = new Map();
    const query = { ...document, select: compile(document.select, roots, new Map()) };
    function collect() {
        const requests = new Map<string, Request>();
        const members: Members<Map<string, Request>> = new Map();
        let current: Map<string, Request> | undefined;
        function row(value: Row, fields: Fields): Row {
            let result = value;
            for (const [key, field] of fields) {
                if (!Object.hasOwn(value, key)) continue;
                const next = visit(value[key], field);
                if (field.name === key && next === value[key]) continue;
                if (result === value) result = { ...value };
                if (key !== field.name) delete result[key];
                result[field.name] = next;
            }
            return result;
        }
        function visit(value: unknown, field: Field): unknown {
            if (value == null) return value;
            const children = field.children;
            if (children) {
                if (!Array.isArray(value)) return row(value as Row, children);
                let result = value;
                for (const [index, child] of value.entries()) {
                    const next = row(child, children);
                    if (next !== child) {
                        if (result === value) result = value.slice();
                        result[index] = next;
                    }
                }
                return result;
            }
            const request: Request = {
                attachment: field.sliced ? (value as Request).attachment : (value as attachment),
                ...(field.sliced && { range: (value as Request).range }),
                ...(field.source && { source: field.source }),
            };
            if (request.attachment == null) return value;
            if (
                typeof request.attachment.id !== "string" ||
                !request.attachment.id ||
                (field.sliced && (!request.range || !validByteRange(request.range)))
            )
                throw invalid("Invalid attachment projection.");
            requests.set(contentKey(request), request);
            current?.set(contentKey(request), request);
            return value;
        }
        function member(
            entries: Map<string | number | null, Map<string, Request>>,
            key: string | number | null,
            value: unknown,
            field: Field
        ) {
            current = new Map();
            entries.set(key, current);
            return visit(value, field);
        }
        return {
            requests,
            members,
            snapshot: (value: Row) => row(value, roots),
            update(batch: LiveQueryBatch): LiveQueryBatch {
                const changes = { ...batch.roots };
                for (const [key, field] of roots) {
                    if (!Object.hasOwn(changes, key)) continue;
                    const change = changes[key]!;
                    const entries = new Map<string | number | null, Map<string, Request>>();
                    members.set(key, entries);
                    if (change.kind === "rows")
                        for (const removed of change.removed) entries.set(removed, new Map());
                    if (key !== field.name) delete changes[key];
                    changes[field.name] =
                        change.kind === "value"
                            ? { ...change, value: member(entries, null, change.value, field) }
                            : {
                                  ...change,
                                  rows: change.rows.map((entry) => ({
                                      ...entry,
                                      value: member(entries, entry.key, entry.value, field) as Row,
                                  })),
                              };
                }
                return { ...batch, roots: changes };
            },
        };
    }
    return { query, collect };
}

export const contentKey = ({ attachment, range, source }: Request) =>
    JSON.stringify([attachment.id, range?.offset ?? 0, range?.length ?? null, ...(source ? [source] : [])]);

/** Finish the cache write before publishing a result. Local reads never call
 * the provider. Process each file's ranges in turn so overlaps reuse coverage. */
export const loadContent = Effect.fn("Replica.loadContent")(function* (
    requests: Iterable<Request>,
    blobs: BlobStorageService | undefined,
    attachments: Pick<ReplicaAttachments, "open"> | undefined,
    local = false
) {
    const files = new Map<string, Request[]>();
    for (const request of requests) {
        const id = request.attachment.id;
        const group = files.get(id) ?? [];
        if (!request.range || (!request.range.offset && request.range.length === undefined))
            files.set(id, [{ attachment: request.attachment }]);
        else if (!group.length || group[0]!.range) {
            group.push(request);
            files.set(id, group);
        }
    }
    if (!files.size) return;
    if (!blobs || !attachments)
        return yield* new BackendError({
            operation: "query.ensureContent",
            kind: "NotImplemented",
            message: "Content requires replica attachment storage.",
            retryable: false,
        });
    yield* Effect.forEach(
        Array.from(files.values()),
        (group) =>
            Effect.forEach(
                group,
                ({ attachment, range }) =>
                    Effect.scoped(
                        Effect.gen(function* () {
                            const record = yield* blobs
                                .metadata(attachment.id)
                                .pipe(
                                    Effect.mapError((c) => classifyBackendFailure("query.ensureContent", c))
                                );
                            if (hasBlobBytes(record, range)) return;
                            if (local)
                                return yield* new BackendError({
                                    operation: "query.ensureContent",
                                    kind: "Unavailable",
                                    retryable: true,
                                    message: "Requested attachment bytes are not available locally.",
                                });
                            const file = yield* attachments.open(attachment, { range });
                            yield* Stream.runDrain(file.stream).pipe(
                                Effect.mapError((c) => classifyBackendFailure("query.ensureContent", c))
                            );
                        })
                    ),
                { discard: true }
            ),
        { concurrency: 4, discard: true }
    );
});

export const contentError = (error: unknown) =>
    error instanceof BackendError ? error : invalid("Invalid content selection.");

// A subset can supply several differently filtered result windows. Only the
// selected rows hold bytes. Replacement acquires before releasing the old scope.
export interface ContentCache {
    metadata?: (localOnly: boolean) => import("@party-stack/ontology-backend/query").QueryReader["metadata"];
    blobs: BlobStorageService;
    hold: (request: Request) => Effect.Effect<void, BackendError, Scope.Scope>;
}
export function contentLifetime(owner: Scope.Scope, cache: Pick<ContentCache, "hold">) {
    const held: Members<Scope.Closeable> = new Map();
    return Effect.fnUntraced(function* (members: Members<Map<string, Request>>, reset: boolean) {
        const retired: Scope.Closeable[] = [];
        if (reset) {
            for (const group of held.values()) for (const scope of group.values()) retired.push(scope);
            held.clear();
        }
        for (const [root, updates] of members) {
            const group = held.get(root) ?? new Map<string | number | null, Scope.Closeable>();
            held.set(root, group);
            // An opaque value replaces the entire root. Switching back to
            // keyed deltas also retires its previous opaque representation.
            if (updates.has(null) || group.has(null)) {
                for (const scope of group.values()) retired.push(scope);
                group.clear();
            }
            for (const [key, requests] of updates) {
                const previous = group.get(key);
                if (previous) retired.push(previous);
                if (!requests.size) {
                    group.delete(key);
                    continue;
                }
                const scope = yield* Scope.fork(owner);
                group.set(key, scope);
                for (const request of requests.values()) yield* Scope.provide(cache.hold(request), scope);
            }
        }
        return Effect.forEach(retired, (scope) => Scope.close(scope, Exit.void), { discard: true });
    });
}
