import { applyOntologyPatch, withDefinitionIds, withoutDefaultIds } from "@party-stack/ontology-spec";
import { compileEffectSchemas, OntologyIRSchema } from "@party-stack/ontology-spec/effect";
import { editableMetadataOntology } from "@party-stack/ontology-spec/meta";
import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { Effect, Schema, Stream } from "effect";
import { BackendError } from "./errors.js";
import { makeOwnedBackend } from "./owned.js";
import { CurrentActionAuthorization } from "./policy.js";
import { queryHandler } from "./query.js";
import type { OntologyBackendService } from "./index.js";
import type { OwnedWriteTransaction } from "./owned.js";
import type { OntologyIR, OntologyPatch } from "@party-stack/ontology-spec";
import type { PatchOntologyParameters } from "@party-stack/ontology-spec/meta";

export interface EditableMetadataOptions {
    /** Dedicated draft namespace. Existing edits survive a process restart. */
    readonly namespace: string;
    readonly initial: OntologyIR;
    /** All-or-nothing administrative access, checked on every read and retry.
     * Return a stable authenticated partition for durable receipts. */
    readonly authorize: (
        request:
            | { readonly kind: "read" }
            | { readonly kind: "patch"; readonly parameters: PatchOntologyParameters }
    ) => Effect.Effect<string, BackendError>;
}

const types = {
    objectTypes: "ObjectType",
    actionTypes: "ActionType",
    functions: "Function",
    linkTypes: "LinkType",
    types: "ValueType",
} as const;
const collections = Object.keys(types) as (keyof typeof types)[];
const error = (kind: BackendError["kind"], message: string) =>
    new BackendError({ operation: "patchOntology", kind, message, retryable: false });
const invalid = () => error("ValidationFailed", "Invalid ontology definition or patch.");
const validate = Schema.decodeUnknownSync(OntologyIRSchema, { onExcessProperty: "error" });
const checked = (base: OntologyIR, patch: OntologyPatch) =>
    Effect.try({
        try: () => withDefinitionIds(validate(applyOntologyPatch(base, patch))),
        catch: invalid,
    });
const describe = (
    { id: ontologyId, displayName, description, context, policy }: OntologyIR,
    version: string
) => ({
    id: "ontology",
    ontologyId,
    version,
    displayName,
    description,
    context,
    policy,
});
const key = (collection: keyof typeof types, row: { id?: string; name?: string }) =>
    collection === "linkTypes" ? row.id! : row.name!;

const patch = Effect.fn("Metadata.patchOntology")(function* (
    tx: OwnedWriteTransaction,
    parameters: PatchOntologyParameters
) {
    const { expectedVersion, ...edits } = parameters;
    const descriptor = yield* tx.get("Ontology", "ontology");
    if (!descriptor || descriptor.version !== expectedVersion)
        return yield* error("Conflict", "The definition changed. Reload before editing.");
    const rows = yield* Effect.forEach(collections, (collection) =>
        Effect.map(
            tx.loadSubset(types[collection]),
            (items) => [collection, items.map((item) => item.value)] as const
        )
    );
    const { id: _id, version: _version, ontologyId, ...properties } = descriptor;
    const base = yield* Effect.try({
        try: () =>
            validate({
                ...properties,
                ...(ontologyId === undefined ? {} : { id: ontologyId }),
                ...Object.fromEntries(rows),
            }),
        catch: invalid,
    });
    const updated = yield* checked(withoutDefaultIds(base), edits);
    // Validate the complete candidate first. Apply one delta by primary key so
    // a rename or a swap never exposes a torn set of definitions to readers.
    for (const collection of collections) {
        if (!edits[collection]) continue;
        const previous = new Map(base[collection].map((item) => [key(collection, item), item]));
        for (const item of updated[collection]) {
            const id = key(collection, item);
            if (!equalValues(previous.get(id), item)) yield* tx.put(types[collection], item);
            previous.delete(id);
        }
        for (const removed of previous.keys()) yield* tx.delete(types[collection], removed);
    }
    const version = crypto.randomUUID();
    yield* tx.put("Ontology", describe(updated, version));
    return { version };
});

/** Drafts are ordinary owned meta rows. The owner journals edits and records
 * the result of an action in the same transaction. No data schema or code is
 * installed by a patch. Expose only the authorized administration surface. */
export const makeEditableMetadataBackend = Effect.fn("Metadata.editable")(function* (
    options: EditableMetadataOptions
) {
    if (!options.namespace.trim())
        return yield* error("InvalidConfiguration", "A draft namespace is required.");
    const backend = yield* makeOwnedBackend({
        ir: editableMetadataOntology,
        namespace: options.namespace,
        resultRetentionMs: Infinity,
        mutators: {
            patchOntology: (tx, request) => patch(tx, request.parameters as PatchOntologyParameters),
        },
    });
    yield* backend.storage.transaction((tx) =>
        Effect.gen(function* () {
            if (yield* tx.get("Ontology", "ontology")) return;
            const initial = yield* checked(options.initial, {});
            for (const collection of collections)
                if (initial[collection].length) yield* tx.append(types[collection], initial[collection]);
            yield* tx.put("Ontology", describe(initial, crypto.randomUUID()));
        })
    );
    const principal = (request: Parameters<typeof options.authorize>[0]) =>
        Effect.flatMap(options.authorize(request), (scope) =>
            scope.trim()
                ? Effect.succeed(scope)
                : Effect.fail(error("Forbidden", "An authorized principal is required."))
        );
    const read = Effect.suspend(() => principal({ kind: "read" }));
    const { actionParameterSchemas } = compileEffectSchemas(editableMetadataOntology);
    const parse = Schema.decodeUnknownEffect(Schema.toEncoded(actionParameterSchemas.patchOntology!), {
        onExcessProperty: "error",
    });
    const changes = backend.changes!;
    const result: OntologyBackendService = {
        name: "editable-metadata",
        sourceId: backend.sourceId,
        networks: [],
        supportsIdempotency: true,
        query: queryHandler(
            (document, settings) => Effect.flatMap(read, () => backend.query(document, settings)),
            (selection, settings) => Effect.flatMap(read, () => backend.query(selection, settings))
        ),
        changes: {
            mode: "journal",
            pull: (settings) => Effect.flatMap(read, () => changes.pull(settings)),
            ...(changes.watch && {
                watch: Effect.flatMap(read, () =>
                    Effect.map(changes.watch!, (stream) => Stream.tap(stream, () => read))
                ),
            }),
        },
        check: () => ({
            intervalMs: 1000,
            version: Effect.flatMap(read, () =>
                backend.storage.read((tx) =>
                    Effect.map(tx.get("Ontology", "ontology"), (row) => row!.version as string)
                )
            ),
        }),
        applyAction: Effect.fn("Metadata.apply")(function* (request) {
            if (request.name !== "patchOntology" || !request.id || request.attachmentUploads?.length)
                return yield* error("InvalidRequest", "Expected a patch with a stable invocation ID.");
            const parameters = (yield* parse(request.parameters).pipe(
                Effect.mapError(invalid)
            )) as PatchOntologyParameters;
            if (!parameters.expectedVersion || collections.some((k) => parameters[k] === null))
                return yield* invalid();
            const scope = yield* principal({ kind: "patch", parameters });
            return yield* backend.applyAction({ ...request, parameters }).pipe(
                Effect.provideService(CurrentActionAuthorization, {
                    scope,
                    parameterSchemas: actionParameterSchemas,
                    apply: (read, action) => Effect.succeed({ read, parameters: action.parameters }),
                })
            );
        }),
        executeFunction: () => Effect.fail(error("NotImplemented", "Metadata has no functions.")),
    };
    return result;
});
