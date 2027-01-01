import {
    objectExecutor,
    makeOntologyBackend,
    watchObjects,
    type BackendError,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { failure, identity } from "./deployments.js";
import type { InstanceRequest, BoundOntology } from "./binding.js";
import type { OntologyReference, ObjectTypeDef } from "@party-stack/ontology-spec";

/** The grant reads one authorized record. It contains neither a general
 * parent backend nor a way to select another key. */
export interface ReferenceGrant {
    readonly source: NonNullable<OntologyReference["source"]>;
    readonly read: Effect.Effect<Record<string, unknown>, BackendError>;
    readonly type: ObjectTypeDef;
    readonly watch: () => ReturnType<NonNullable<OntologyBackendService["watch"]>>;
    readonly refresh: () => ReturnType<NonNullable<OntologyBackendService["refresh"]>>;
    readonly handles: Pick<OntologyBackendService, "attachments" | "encrypted">;
    readonly egress?: BoundOntology["egress"];
}

/** Turn a grant into an ordinary, read-only query source. Type projection is
 * done at build time, then narrowed again for this caller. A conditional
 * property can be absent even when the module declared it required. */
export function makeParentObject(request: InstanceRequest, grant: ReferenceGrant) {
    const ir = request.ontology;
    const object = ir.objectTypes[0]!;
    const columns = new Map(grant.type.properties.map((p) => [p.name, p]));
    const properties = object.properties.flatMap((field) => {
        const visible = columns.get(field.name);
        return visible ? [{ ...field, type: visible.type }] : [];
    });
    const source = { ...ir, objectTypes: [{ ...object, properties }] };
    const backend = makeOntologyBackend({
        ir: source,
        name: "parent-object",
        sourceId: identity([request.partition.namespace, request.principal, grant.source]),
        context: request.context,
        execute: objectExecutor((selection) =>
            Effect.gen(function* () {
                const { query } = yield* compileObjectSubset(source, selection, request.context);
                const row = yield* grant.read;
                const value = Object.fromEntries(
                    properties.filter((p) => Object.hasOwn(row, p.name)).map((p) => [p.name, row[p.name]])
                );
                return {
                    rows: evaluateQuery([{ key: grant.source.primaryKey, value }], query ?? {}),
                    complete: true,
                };
            })
        ),
        watch: watchObjects(() => grant.watch()),
        refresh: grant.refresh,
        action: () => undefined,
        executeFunction: () => Effect.fail(failure("NotFound", "Resource not found.")),
        ...grant.handles,
    });
    return { backend, source };
}
