import {
    Type,
    validate,
    immutableDefinition,
    moduleSlots,
    type ModuleRelease,
    type ModuleInterface,
    type ModuleRequirements,
    type ModuleOutput,
    type ModuleField,
    type NamedTypeDef,
    type TypeDef,
    type OntologyIR,
    type schema,
} from "@party-stack/ontology-spec";
import { TypeDefSchema, compileEffectStruct, structScope } from "@party-stack/ontology-spec/effect";
import canonical from "@party-stack/ontology-spec/schema";
import { handleTypes, resolveType } from "@party-stack/ontology-spec/utils";
import { Schema } from "effect";
import { fingerprint } from "./identity.js";
import { contractId, versionRange, verifyRelease } from "./release.js";

/** An install form needs the field types and contract IDs, never the
 * imported implementation or an executable module factory. */
export function describeModule(inputs: ModuleRequirements, outputs?: ModuleRequirements): ModuleInterface {
    const types = new Map<string, NamedTypeDef>();
    const keys = new Map<string, TypeDef>();
    const declare = (field: schema.Value) => {
        for (const dep of field.dependencies) {
            if ("object" in dep) {
                const key = typeof dep.key === "object" ? Type.reference(dep.key.reference) : Type[dep.key]();
                const prior = keys.get(dep.object);
                if (prior && JSON.stringify(prior) !== JSON.stringify(key))
                    throw new TypeError("Conflicting primary keys for " + dep.object);
                keys.set(dep.object, key);
            } else {
                const { type, ...options } =
                    "type" in dep.declaration ? dep.declaration : { type: dep.declaration };
                const entry = { ...options, name: dep.name, type: type.ir };
                const prior = types.get(dep.name);
                if (prior) {
                    if (JSON.stringify(prior) !== JSON.stringify(entry))
                        throw new TypeError("Conflicting named types for " + dep.name);
                } else {
                    types.set(dep.name, entry);
                    declare(type);
                }
            }
        }
    };
    function fields(ports: ModuleRequirements) {
        return Object.entries(ports).map(([name, field]): ModuleField => {
            const base = { name, displayName: name };
            if ("resource" in field) return { ...base, type: { kind: field.resource } };
            if ("type" in field) {
                // Installation policies use the existing Expression IR. Only the
                // reachable declarations enter the installer's portable schema.
                const type = Type.reference(field.type);
                for (const entry of structScope(canonical, [{ ...base, type }]).types) {
                    const prior = types.get(entry.name);
                    if (prior && prior !== entry)
                        throw new TypeError("Conflicting named types for " + entry.name);
                    types.set(entry.name, entry);
                }
                return { ...base, type: field.optional ? Type.optional(type) : type };
            }
            if ("signature" in field) {
                const output = declaredOutput(field);
                return { ...output, ...base, module: field.signature, output: field.output };
            }
            if ("ir" in field) {
                if ("limits" in field) throw new TypeError("Network policy belongs to the issued grant.");
                if (field.ir.kind === "egressReference") return { ...base, type: Type.egressReference(name) };
                if ("dependencies" in field) declare(field);
                const target = "target" in field ? field.target : undefined;
                return {
                    ...base,
                    type: field.ir,
                    ...(target !== null &&
                        typeof target === "object" && { contract: contractId(target as OntologyIR) }),
                };
            }
            const ontology = "ontology" in field ? field.ontology : field;
            if (!ontology.id) throw new TypeError("A module contract requires an ontology ID for " + name);
            return {
                ...base,
                type: Type.ontologyReference({ ontology: ontology.id }),
                contract: contractId(field),
                ...("ontology" in field && { range: field.range }),
            };
        });
    }
    const imports = fields(inputs),
        exports = outputs && fields(outputs);
    return immutableDefinition({
        imports,
        ...(exports && { exports }),
        types: [...types.values()],
        objectKeys: Object.fromEntries(keys),
    });
}

/** Inspect a packaged implementation without loading or running its code.
 * Value settings have already been compiled. All unresolved resources,
 * including those inferred from handle properties, must still be bound. */
export function releaseInterface(input: ModuleRelease): ModuleInterface {
    const release = verifyRelease(input);
    const { manifest } = release;
    const { ontology } = manifest;
    if (!ontology.id) throw new TypeError("Publishing a contract requires an ontology ID.");
    const { slots, egress, properties, targets, values } = moduleSlots({ release });
    const imports = [...slots].sort().map((name): ModuleField => {
        const base = { name, displayName: name };
        if (properties.has(name)) return { ...base, type: { kind: "egressAuthorityReference" } };
        const value = values.get(name);
        if (value) return { ...base, type: value };
        if (egress.has(name)) return { ...base, type: Type.egressReference(name) };
        const entry = Object.hasOwn(manifest.imports ?? {}, name) ? manifest.imports![name] : undefined;
        const id = entry?.type?.value.ontology ?? entry?.object?.id ?? (targets.has(name) ? name : undefined);
        if (!id || (targets.has(name) && id !== name))
            throw new TypeError("Missing or conflicting ontology ID on import " + name + ".");
        return {
            ...base,
            type: Type.ontologyReference({ ontology: id }),
            ...(entry && { contract: entry.contract }),
            ...(entry?.version && { range: entry.version }),
        };
    });
    return immutableDefinition({
        imports,
        exports: [
            {
                name: "ontology",
                displayName: ontology.id,
                type: Type.ontologyReference({ ontology: ontology.id }),
                contract: contractId(ontology),
            },
        ],
        types: [],
        objectKeys: {},
    });
}

const name = Schema.NonEmptyString;
const named = Schema.Struct({
    name,
    type: TypeDefSchema,
    id: Schema.optional(name),
    nominal: Schema.optional(Schema.Boolean),
    description: Schema.optional(Schema.String),
    deprecated: Schema.optional(Schema.Struct({ message: Schema.String })),
});
const port = Schema.Struct({
    name,
    displayName: Schema.String,
    description: Schema.optional(Schema.String),
    type: Schema.Union([
        TypeDefSchema,
        Schema.Struct({
            kind: Schema.Literals([
                "egressAuthorityReference",
                "ingressReference",
                "ingressAuthorityReference",
            ]),
        }),
    ]),
    contract: Schema.optional(name),
    range: Schema.optional(versionRange),
});
const signature = Schema.Struct({
    imports: Schema.Array(port),
    exports: Schema.optional(Schema.Array(port)),
    types: Schema.Array(named),
    objectKeys: Schema.Record(name, TypeDefSchema),
});
const fieldSchema = Schema.Struct({
    ...port.fields,
    module: Schema.optionalKey(signature),
    output: Schema.optionalKey(name),
});
export const moduleInterfaceSchema = Schema.Struct({
    ...signature.fields,
    imports: Schema.Array(fieldSchema),
    exports: Schema.optional(Schema.Array(fieldSchema)),
});
const decode = Schema.decodeUnknownSync(moduleInterfaceSchema);

// Resource fields are supplied by the installer. They never go through
// the ordinary object codec as if they were data.
function isResource(
    type: ModuleField["type"]
): type is
    | Exclude<ModuleField["type"], TypeDef>
    | Extract<TypeDef, { kind: "egressReference" | "ontologyReference" }> {
    return (
        type.kind === "ontologyReference" ||
        type.kind === "egressReference" ||
        type.kind === "ingressReference" ||
        type.kind === "ingressAuthorityReference" ||
        type.kind === "egressAuthorityReference"
    );
}

/** Validate the data part of a module independently of the code that built
 * it. Value fields reuse the ontology codecs, including named types, object
 * key types and constraints. Only top-level resource slots convey authority. */
export function moduleFields(input: ModuleInterface, side: "imports" | "exports") {
    const ir = decode(input, { onExcessProperty: "error" }) as ModuleInterface;
    const fields = ir[side];
    if (!fields) throw new TypeError("No declared module " + side + ".");
    const names = new Set<string>();
    if (new Set(ir.types.map((t) => t.name)).size !== ir.types.length)
        throw new TypeError("Duplicate named type.");
    const scope: OntologyIR = {
        types: [...ir.types],
        objectTypes: Object.entries(ir.objectKeys).map(([name, type]) => ({
            name,
            displayName: name,
            pluralDisplayName: name,
            title: "id",
            primaryKey: "id",
            properties: [{ name: "id", displayName: "id", type }],
        })),
        linkTypes: [],
        actionTypes: [],
        functions: [],
    };
    const result = validate(scope);
    if (result.kind === "err")
        throw new TypeError(
            "Invalid module type declarations. " + result.value.map((i) => i.message).join(" ")
        );
    for (const key of Object.values(ir.objectKeys)) {
        const kind = resolveType(scope, key).kind;
        if (kind !== "string" && kind !== "integer") throw new TypeError("Invalid module object key.");
    }
    const types = new Map(scope.types.map((t) => [t.name, t.type]));
    const values: (ModuleField & { type: TypeDef })[] = [];
    for (const field of fields) {
        if (names.has(field.name)) throw new TypeError("Duplicate module field " + field.name);
        names.add(field.name);
        const { type } = field;
        if (type.kind === "egressReference" && type.value.egress !== field.name)
            throw new TypeError("Mismatched egress name.");
        if ((field.range !== undefined || field.contract !== undefined) && type.kind !== "ontologyReference")
            throw new TypeError("A module contract requires an ontology input.");
        if (
            type.kind === "ontologyReference" &&
            type.value.ontology === undefined &&
            (field.contract !== undefined || field.range !== undefined)
        )
            throw new TypeError("A module contract requires a named ontology.");
        if (field.module) {
            const output = field.output && moduleOutputs(field.module).get(field.output);
            if (
                !output ||
                type.kind !== "ontologyReference" ||
                output.type.value.ontology !== type.value.ontology ||
                output.contract !== field.contract ||
                output.range !== field.range
            )
                throw new TypeError("Mismatched module interface.");
        } else if (field.output !== undefined) throw new TypeError("An output name requires a module.");
        if (isResource(type)) continue;
        if (
            [...handleTypes(type, types)].some(
                (t) =>
                    t.kind === "egressReference" ||
                    t.kind === "ontologyReference" ||
                    t.kind === "subscription"
            )
        )
            throw new TypeError("Declare each capability as its own module field.");
        values.push({ ...field, type });
    }
    const verify = Schema.decodeUnknownOption(Schema.toType(compileEffectStruct(scope, values)), {
        onExcessProperty: "error",
    });
    // A build binds providers. A running action binds stored handles. Both
    // must satisfy exactly the same names, required slots and value schema.
    const label = side === "imports" ? "input" : "output";
    const bind = <R>(input: unknown, resource: (field: ModuleField, value: unknown) => R) => {
        if (!input || typeof input !== "object" || Array.isArray(input))
            throw new TypeError("Expected module " + side);
        const data: Record<string, unknown> = Object.create(null);
        const resources: R[] = [];
        for (const name of Object.keys(input))
            if (!names.has(name)) throw new TypeError("Unknown module " + label + " " + name);
        for (const field of fields) {
            const { name, type } = field;
            if (!Object.hasOwn(input, name)) {
                if (type.kind === "optional") continue;
                throw new TypeError("Missing module " + label + " " + name);
            }
            const item = (input as Record<string, unknown>)[name];
            if (isResource(type)) resources.push(resource(field, item));
            else data[name] = item;
        }
        // Read mutable configuration once. Do not snapshot capabilities,
        // since two slots can deliberately share one provider's identity.
        const values = immutableDefinition(data);
        if (verify(values)._tag === "None") throw new TypeError("Invalid module " + label + " values.");
        return { values, resources };
    };
    return { fields, bind };
}

/** Instance activation can borrow an issued handle. Only the installer can
 * supply authority to mint grants. Apply the same check to serialized graphs. */
export function instanceFields(ir: ModuleInterface) {
    const decoded = moduleFields(ir, "imports");
    for (const field of decoded.fields) {
        if (field.module) throw new TypeError("A runtime input must be a value or handle.");
        if (field.type.kind === "ingressAuthorityReference" || field.type.kind === "ingressReference")
            throw new TypeError("Only installation can supply listener grants.");
        if (field.type.kind === "egressAuthorityReference")
            throw new TypeError("Only installation can grant egress authority.");
    }
    return decoded;
}

/** Runtime modules have one typed input environment and one or more
 * addressable ontology exports. A package cannot alias two names to the
 * same ontology ID because stored references select their target by ID. */
export function moduleOutputs(ir: ModuleInterface) {
    const outputs = new Map<
        string,
        ModuleField & { type: { kind: "ontologyReference"; value: { ontology: string } } }
    >();
    const ids = new Set<string>();
    for (const field of moduleFields(ir, "exports").fields) {
        if (
            field.type.kind !== "ontologyReference" ||
            !field.type.value.ontology?.trim() ||
            field.type.value.ontology.trim() !== field.type.value.ontology ||
            field.name.trim() !== field.name ||
            field.range ||
            field.module ||
            ids.has(field.type.value.ontology)
        )
            throw new TypeError("Expected named module exports with distinct ontology IDs.");
        ids.add(field.type.value.ontology);
        outputs.set(field.name, {
            ...field,
            type: { kind: "ontologyReference", value: { ontology: field.type.value.ontology } },
        });
    }
    if (!outputs.size) throw new TypeError("A runtime module must export at least one ontology.");
    instanceFields(ir);
    return outputs;
}

/** Keep the authoring target consistent with the portable declaration,
 * including the distinction between a logical ID and an empty schema. */
export function declaredOutput(provider: ModuleOutput) {
    const entry = moduleOutputs(provider.signature).get(provider.output);
    const target = provider.target;
    if (
        !entry ||
        entry.type.value.ontology !== (typeof target === "string" ? target : target.id) ||
        entry.contract !== (typeof target === "string" ? undefined : contractId(target))
    )
        throw new TypeError("Incompatible module signature for " + provider.output + ".");
    return entry;
}

// Exact equality is intentional. A module cannot gain a larger egress
// grant or a new handle simply by claiming a compatible ontology export.
export function matchesModuleInputs(expected: ModuleInterface, actual?: ModuleInterface) {
    const signature = (ir?: ModuleInterface) => {
        const order = (a: { name: string }, b: { name: string }) =>
            a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
        return fingerprint({
            imports: [...(ir?.imports ?? [])].sort(order),
            types: [...(ir?.types ?? [])].sort(order),
            keys: ir?.objectKeys ?? {},
        });
    };
    return signature(expected) === signature(actual);
}

/** A dynamic field can accept any named provider. A runtime export also
 * checks its routing key. A declared schema requires the exact contract. */
export function matchesOntology(
    target: Pick<ModuleField, "type" | "contract">,
    ontology: string | undefined,
    contract: string | undefined
) {
    return (
        target.type.kind === "ontologyReference" &&
        !!ontology &&
        (target.type.value.ontology === undefined || target.type.value.ontology === ontology) &&
        (target.contract === undefined || target.contract === contract)
    );
}

// An unknown shape is different from even a completely empty schema.
export const openContractId = (id: string) => fingerprint({ ontology: id });
