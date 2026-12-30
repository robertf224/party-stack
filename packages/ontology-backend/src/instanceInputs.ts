import { SourcedOntologyReference, SourcedEgressReference } from "@party-stack/ontology-spec/effect";
import { containsOntologyReference, containsEgressReference } from "@party-stack/ontology-storage";
import { moduleFingerprint, moduleFields } from "@party-stack/ontology-storage/module";
import { Table, type TablesService } from "@party-stack/ontology-storage/tables";
import { Effect, Schema } from "effect";
import { BackendError, classifyBackendFailure } from "./errors.js";
import type { OwnedReadTransaction } from "./owned.js";
import type { ModuleInterface, OntologyIR, OntologyReference } from "@party-stack/ontology-spec";

type Values = Readonly<Record<string, unknown>>;
type Identity = Pick<OntologyReference, "ontology" | "id">;
export type InstanceParameters = ReadonlyMap<
    string,
    {
        readonly inputs: ModuleInterface;
        /** Validate on allocation, on open and when using a retained instance. */
        readonly check?: (values: Values) => Effect.Effect<void, BackendError>;
    }
>;
const invalid = () =>
    new BackendError({
        operation: "instantiate",
        kind: "InvalidRequest",
        message: "Invalid instance inputs.",
        retryable: false,
    });
const unavailable = () =>
    new BackendError({
        operation: "ontology.open",
        kind: "NotFound",
        message: "Instance unavailable.",
        retryable: false,
    });
const storage = (e: unknown) => classifyBackendFailure("storage", e);

function compile(declaration: ModuleInterface) {
    const { names, fields, verify } = moduleFields(declaration, "imports");
    const resources = fields.filter(
        (f) => f.type.kind === "egressReference" || f.type.kind === "ontologyReference"
    );
    const version = moduleFingerprint(declaration);
    function parse(input: unknown) {
        if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid();
        const values: Record<string, unknown> = Object.create(null);
        for (const [key, x] of Object.entries(input)) {
            if (!names.has(key)) throw invalid();
            values[key] = x;
        }
        const handles = resources.map(({ name, type }) => {
            const ref =
                type.kind === "ontologyReference"
                    ? Schema.decodeUnknownSync(SourcedOntologyReference)(values[name])
                    : Schema.decodeUnknownSync(SourcedEgressReference)(values[name]);
            if (
                type.kind === "ontologyReference" &&
                (!("ontology" in ref) || ref.ontology !== type.value.ontology)
            )
                throw invalid();
            delete values[name];
            return { name, ref };
        });
        const decoded = verify(values);
        if (decoded._tag === "None") throw invalid();
        return { values: decoded.value, handles };
    }
    return { version, parse };
}

/** Private to an authority. Only immutable parameter values and verified property
 * locators are stored. Neither an open HTTP client nor a user's credentials survive
 * the transaction. Stored locators must be reauthorized on every open and use. */
export function instanceInputs(
    ir: OntologyIR,
    tables: TablesService,
    namespace: string,
    parameters: InstanceParameters | undefined
) {
    const bindings = Table.make<{ version: string; inputs: Values }>({
        name: JSON.stringify(["backend", namespace, "instances"]),
    });
    const schemas = new Map(
        Array.from(parameters ?? [], ([name, value]) => [
            name,
            { ...compile(value.inputs), check: value.check },
        ])
    );
    const key = (ref: Identity) => JSON.stringify([ref.ontology, ref.id]);
    const create = (tx: OwnedReadTransaction) =>
        Effect.fnUntraced(function* (ref: Identity, input: unknown) {
            const schema = schemas.get(ref.ontology);
            if (!schema) {
                if (input !== undefined) return yield* invalid();
                return;
            }
            const { values, handles } = yield* Effect.try({ try: () => schema.parse(input), catch: invalid });
            if (schema.check) yield* schema.check(values);
            for (const { ref: handle } of handles) {
                const { objectType, property, primaryKey } = handle.source;
                const target = ir.objectTypes
                    .find((o) => o.name === objectType)
                    ?.properties.find((f) => f.name === property);
                if (!target) return yield* invalid();
                const row = yield* (
                    tx.referenceRow?.(objectType, primaryKey, ir) ?? tx.get(objectType, primaryKey)
                );
                if (
                    !row ||
                    !Object.hasOwn(row, property) ||
                    !("ontology" in handle
                        ? containsOntologyReference(ir, target.type, row[property], handle)
                        : containsEgressReference(ir, target.type, row[property], handle))
                )
                    return yield* invalid();
            }
            const inputs = { ...values, ...Object.fromEntries(handles.map(({ name, ref }) => [name, ref])) };
            yield* tables
                .put(bindings, key(ref), { version: schema.version, inputs })
                .pipe(Effect.mapError(storage));
        });
    const read = Effect.fnUntraced(function* (ref: Identity) {
        const schema = schemas.get(ref.ontology);
        if (!schema) return;
        const record = yield* tables.get(bindings, key(ref)).pipe(Effect.mapError(storage));
        if (!record || record.version !== schema.version) return yield* unavailable();
        const inputs = yield* Effect.try({ try: () => schema.parse(record.inputs), catch: unavailable });
        return { ...inputs, check: schema.check?.(inputs.values) };
    });
    return { create, read };
}
