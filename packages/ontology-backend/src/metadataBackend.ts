import { cloneDefinition, defineModule, o, withDefinitionIds } from "@party-stack/ontology-spec";
import metaOntology from "@party-stack/ontology-spec/meta";
import { evaluateQuery } from "@party-stack/ontology-storage";
import {
    installModuleIn,
    readModuleState,
    moduleIdentity,
    revisionGuard,
} from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Schema, Stream } from "effect";
import { BackendError, classifyBackendFailure } from "./errors.js";
import { checkInstalledCapture } from "./history.js";
import { makeOntologyBackend, queryHandler } from "./query.js";
import { compileObjectSubset } from "./subset.js";
import type { OntologyBackendService, SubsetWatchEvent, ActionReceipt } from "./index.js";
import type { OwnedStoreAdapter } from "./owned.js";
import type { OntologyIR, OntologyModule } from "@party-stack/ontology-spec";
import type { BlobStorageService } from "@party-stack/ontology-storage/blobs";
import type { ModuleState } from "@party-stack/ontology-storage/module";
import type { TablesService } from "@party-stack/ontology-storage/tables";
export interface MetadataBackendOptions {
    /** Emits when the definition this backend describes has been replaced. Watches report it as
     * a reset, so a replica of the metadata reloads it. */
    readonly replaced?: Stream.Stream<unknown, BackendError>;
}
/** Serve a definition as meta ontology rows. */
export function makeMetadataBackend(
    ir: OntologyIR,
    options: MetadataBackendOptions = {}
): OntologyBackendService {
    return metadataRows(ir, options);
}

function metadataRows(
    ir: OntologyIR,
    options: MetadataBackendOptions,
    module?: {
        readonly meta: OntologyIR;
        readonly active: Active;
    }
): OntologyBackendService {
    const schema = module?.meta ?? metaOntology;
    // Meta rows always carry ids; a definition without them is given its defaults.
    ir = withDefinitionIds(cloneDefinition(ir));

    return makeOntologyBackend({
        ir: schema,
        name: "local-metadata",
        sourceId: "local-metadata",
        supportsIdempotency: false,
        scan: (request) =>
            Effect.flatMap(compileObjectSubset(schema, request), (subset) =>
                Effect.suspend(() => {
                    const rows: Record<string, readonly object[]> = {
                        Ontology: [
                            {
                                id: "ontology",
                                displayName: ir.displayName,
                                description: ir.description,
                                context: ir.context,
                                policy: ir.policy,
                            },
                        ],
                        ObjectType: ir.objectTypes,
                        ValueType: ir.types,
                        LinkType: ir.linkTypes,
                        ActionType: ir.actionTypes,
                        Function: ir.functions,
                        Module: module ? [{ id: "active", ...module.active }] : [],
                    };
                    const type = schema.objectTypes.find((type) => type.name === subset.objectType);
                    if (!type)
                        return Effect.fail(
                            new BackendError({
                                operation: "loadSubset",
                                kind: "InvalidRequest",
                                message: "Unknown metadata object type.",
                                retryable: false,
                            })
                        );
                    return Effect.succeed({
                        rows: evaluateQuery(
                            rows[subset.objectType]!.map((row) => ({
                                key: (row as Record<string, unknown>)[type.primaryKey] as string,
                                value: row as Record<string, unknown>,
                            })),
                            subset.query ?? {}
                        ),
                        complete: true,
                    });
                })
            ),
        ...(options.replaced && {
            watch: () => Effect.succeed(Stream.map(options.replaced!, (): SubsetWatchEvent => "reset")),
        }),
        applyAction: () =>
            Effect.fail(
                new BackendError({
                    operation: "applyAction",
                    kind: "NotImplemented",
                    message: "Metadata is read-only.",
                    retryable: false,
                })
            ),
        executeFunction: () =>
            Effect.fail(
                new BackendError({
                    operation: "executeFunction",
                    kind: "NotImplemented",
                    message: "Local metadata has no functions.",
                    retryable: false,
                })
            ),
    });
}

const text = (name: string) => ({ name, displayName: name, type: o.string({}) });
const version = [text("revision"), text("version")];
type Active = { revision: string; version: string };
const installed = (namespace: string, state: ModuleState): Active => ({
    revision: state.revision,
    version: JSON.stringify([namespace, state.layout.generation, state.release]),
});
/** Administrative metadata is an opt-in capability. Ordinary metadata stays read-only. */
export const moduleMetadataOntology: OntologyIR = {
    ...metaOntology,
    objectTypes: [
        ...metaOntology.objectTypes,
        {
            name: "Module",
            displayName: "Module",
            pluralDisplayName: "Modules",
            primaryKey: "id",
            properties: [text("id"), ...version],
        },
    ],
    actionTypes: [
        {
            name: "activateModule",
            displayName: "Activate a staged ontology revision",
            parameters: [text("expectedVersion"), text("targetRevision")],
            logic: [],
            returnType: o.struct({ fields: version }),
        },
    ],
};

const activationSchema = Schema.Struct({
    expectedVersion: Schema.NonEmptyString,
    targetRevision: Schema.NonEmptyString,
});
type Activation = typeof activationSchema.Type;
export interface ModuleMetadataOptions {
    readonly namespace: string;
    readonly tables: TablesService;
    readonly blobs?: BlobStorageService;
    /** Pass the authority's capture binding when it uses a native log. */
    readonly store?: Pick<OwnedStoreAdapter, "capture">;
    /** Immutable releases registered by this deployment. No caller-supplied code, expressions or locators. */
    readonly releases: readonly OntologyModule[];
    /** Authenticate every read, activation and retry. Return the principal's stable receipt partition. */
    readonly authorize: (
        request: { readonly kind: "read" } | { readonly kind: "activate"; readonly activation: Activation }
    ) => Effect.Effect<string, BackendError>;
}
const activationError = (kind: BackendError["kind"], message: string) =>
    new BackendError({
        kind,
        message,
        operation: "activateModule",
        retryable: false,
    });
const activationBoundary = <A>(effect: Effect.Effect<A, unknown>) =>
    effect.pipe(Effect.mapError((cause) => classifyBackendFailure("activateModule", cause)));
export function makeModuleMetadataBackend(options: ModuleMetadataOptions): OntologyBackendService {
    const { tables, namespace, blobs, authorize } = options;
    const releases = new Map<
        string,
        { module: OntologyModule; release: string; metadata: Map<number, OntologyBackendService> }
    >();
    for (const staged of options.releases) {
        const module = defineModule(staged);
        if (!module.revision || releases.has(module.revision))
            throw new TypeError("Staged revisions must be nonempty and unique.");
        releases.set(module.revision, {
            module,
            release: moduleIdentity(module).release,
            metadata: new Map(),
        });
    }
    // Retain the receipt partition used by the initial activation endpoint.
    const receipts = Table.make<{ fingerprint: string; result: Active }>({
        name: JSON.stringify(["ontology", namespace, "patches"]),
    });
    const principal = (request: Parameters<typeof authorize>[0]) =>
        Effect.flatMap(authorize(request), (scope) =>
            scope
                ? Effect.succeed(scope)
                : Effect.fail(activationError("Forbidden", "An authorized scope is required."))
        );
    const read = Effect.gen(function* () {
        yield* principal({ kind: "read" });
        const state = yield* activationBoundary(readModuleState(tables, namespace));
        const entry = state && releases.get(state.revision);
        if (!state || !entry || entry.release !== state.release)
            return yield* activationError(
                "SchemaMismatch",
                "The active release is unavailable in this deployment."
            );
        const generation = state.layout.generation;
        let backend = entry.metadata.get(generation);
        if (!backend) {
            backend = metadataRows(
                entry.module.ontology,
                {},
                { meta: moduleMetadataOntology, active: installed(namespace, state) }
            );
            entry.metadata.clear();
            entry.metadata.set(generation, backend);
        }
        return { backend, version: installed(namespace, state).version };
    });
    return {
        name: "module-metadata",
        sourceId: JSON.stringify(["module-metadata", namespace]),
        supportsIdempotency: true,
        networks: [],
        query: queryHandler(
            (document, settings) => Effect.flatMap(read, (r) => r.backend.query(document, settings)),
            (selection, settings) => Effect.flatMap(read, (r) => r.backend.query(selection, settings))
        ),
        check: () => ({ intervalMs: 1000, version: Effect.map(read, (r) => r.version) }),
        applyAction: Effect.fn("Module.activateModule")(function* (request) {
            if (request.name !== "activateModule" || !request.id || request.attachmentUploads?.length)
                return yield* activationError(
                    "InvalidRequest",
                    "Activation requires a stable invocation ID and no attachments."
                );
            const activation = yield* Schema.decodeUnknownEffect(activationSchema)(request.parameters, {
                onExcessProperty: "error",
            }).pipe(Effect.mapError(() => activationError("InvalidRequest", "Invalid activation request.")));
            const scope = yield* principal({ kind: "activate", activation });
            const key = JSON.stringify([scope, request.id]);
            const target = releases.get(activation.targetRevision);
            if (!target) return yield* activationError("NotFound", "Unknown staged revision.");
            const fingerprint = JSON.stringify([activation.expectedVersion, target.release]);
            const receipt = (result: Active): ActionReceipt => ({
                operationId: request.id,
                outcome: "committed",
                result,
            });
            return yield* activationBoundary(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const previous = yield* tx.get(receipts, key, { forUpdate: true });
                        if (previous) {
                            if (previous.fingerprint !== fingerprint)
                                return yield* activationError(
                                    "Conflict",
                                    "This operation ID identifies another activation."
                                );
                            return receipt(previous.result);
                        }
                        const active = yield* readModuleState(tables, namespace);
                        if (!active || installed(namespace, active).version !== activation.expectedVersion)
                            return yield* activationError(
                                "Conflict",
                                "The installation changed. Reload before activating."
                            );
                        if (active.release !== releases.get(active.revision)?.release)
                            return yield* activationError("SchemaMismatch", "Unknown active implementation.");
                        if (target.module.implementation?.id !== active.implementation?.id)
                            return yield* activationError(
                                "InvalidRequest",
                                "Implementation changes require deployment."
                            );
                        const installation = yield* installModuleIn(tx, {
                            namespace,
                            blobs,
                            module: target.module,
                            expected: revisionGuard(active),
                        });
                        yield* checkInstalledCapture({
                            model: installation.model,
                            generation: installation.state.dataGeneration,
                            tables,
                            capture: options.store?.capture,
                        });
                        const result = installed(namespace, installation.state);
                        yield* tx.put(receipts, key, { fingerprint, result });
                        return receipt(result);
                    })
                )
            );
        }),
        executeFunction: () =>
            Effect.fail(activationError("NotImplemented", "Module metadata has no functions.")),
    };
}
