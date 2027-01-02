import { cloneDefinition, withDefinitionIds } from "@party-stack/ontology-spec";
import metaOntology from "@party-stack/ontology-spec/meta";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Effect, Stream } from "effect";
import { BackendError } from "./errors.js";
import { packagePredictions } from "./predictions.js";
import { objectExecutor, makeOntologyBackend } from "./query.js";
import { compileObjectSubset } from "./subset.js";
import type { OntologyBackendService, SubsetWatchEvent } from "./index.js";
import type { OntologyIR } from "@party-stack/ontology-spec";
export interface MetadataBackendOptions {
    /** Only supply for a projected, authorized definition of an installed release. */
    readonly release?: { readonly id: string; readonly generation: number };
    /** Emits when the definition this backend describes has been replaced. Watches report it as
     * a reset, so a replica of the metadata reloads it. */
    readonly replaced?: Stream.Stream<unknown, BackendError>;
}
/** Serve a definition as meta ontology rows. */
export function makeMetadataBackend(
    ir: OntologyIR,
    options: MetadataBackendOptions = {}
): OntologyBackendService {
    const schema = metaOntology;
    // Meta rows always carry ids; a definition without them is given its defaults.
    ir = withDefinitionIds(cloneDefinition(ir));
    const packaged = options.release && packagePredictions(ir.actionTypes, options.release);

    return makeOntologyBackend({
        ir: schema,
        name: "local-metadata",
        sourceId: "local-metadata",
        supportsIdempotency: false,
        execute: objectExecutor((request) =>
            Effect.flatMap(compileObjectSubset(schema, request), (subset) =>
                Effect.suspend(() => {
                    const rows: Record<string, readonly object[]> = {
                        Ontology: [
                            {
                                id: "ontology",
                                ...(packaged && { release: packaged.manifest }),
                                ontologyId: ir.id,
                                displayName: ir.displayName,
                                description: ir.description,
                                user: ir.user,
                                context: ir.context,
                                policy: ir.policy,
                            },
                        ],
                        ObjectType: ir.objectTypes,
                        ValueType: ir.types,
                        LinkType: ir.linkTypes,
                        ActionType: packaged?.contracts ?? ir.actionTypes,
                        Prediction: packaged?.artifacts ?? [],
                        Function: ir.functions,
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
            )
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
