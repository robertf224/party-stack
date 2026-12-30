import {
    Type,
    validate,
    immutableDefinition,
    moduleSlots,
    type ModuleRelease,
    checkedEgressLimits,
    egressMethods,
    type ModuleInterface,
    type ModuleRequirements,
    type ModuleField,
    type NamedTypeDef,
    type TypeDef,
    type OntologyIR,
    type schema,
} from "@party-stack/ontology-spec";
import { TypeDefSchema, compileEffectStruct } from "@party-stack/ontology-spec/effect";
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
            if ("signature" in field) {
                const output = field.signature.exports?.[0];
                if (
                    !output ||
                    output.type.kind !== "ontologyReference" ||
                    field.signature.exports?.length !== 1 ||
                    output.type.value.ontology !== field.target.id
                )
                    throw new TypeError("Expected a module with one ontology export.");
                return { ...output, ...base, module: field.signature };
            }
            if ("ir" in field) {
                if ("limits" in field) {
                    if (field.ir.kind !== "egressReference")
                        throw new TypeError("Egress limits require an egress input.");
                    const limits = checkedEgressLimits(field.limits);
                    return {
                        ...base,
                        type: Type.egressReference(name),
                        ...(Object.keys(limits).length && { limits }),
                    };
                }
                declare(field);
                if (field.ir.kind === "egressReference") return { ...base, type: Type.egressReference(name) };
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
                type: Type.ontologyReference(ontology.id),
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
    const { slots, egress, targets } = moduleSlots({ release });
    const imports = [...slots].sort().map((name): ModuleField => {
        const base = { name, displayName: name };
        if (egress.has(name)) return { ...base, type: Type.egressReference(name) };
        const entry = Object.hasOwn(manifest.imports ?? {}, name) ? manifest.imports![name] : undefined;
        const id = entry?.type?.value.ontology ?? entry?.object?.id ?? (targets.has(name) ? name : undefined);
        if (!id || (targets.has(name) && id !== name))
            throw new TypeError("Missing or conflicting ontology ID on import " + name + ".");
        return {
            ...base,
            type: Type.ontologyReference(id),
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
                type: Type.ontologyReference(ontology.id),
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
    type: TypeDefSchema,
    contract: Schema.optional(name),
    range: Schema.optional(versionRange),
    limits: Schema.optional(
        Schema.Struct({
            methods: Schema.optional(Schema.Array(Schema.Literals(egressMethods))),
            pathPrefix: Schema.optional(name),
            webSocket: Schema.optional(Schema.Boolean),
        })
    ),
});
const signature = Schema.Struct({
    imports: Schema.Array(port),
    exports: Schema.optional(Schema.Array(port)),
    types: Schema.Array(named),
    objectKeys: Schema.Record(name, TypeDefSchema),
});
const fieldSchema = Schema.Struct({ ...port.fields, module: Schema.optionalKey(signature) });
export const moduleInterfaceSchema = Schema.Struct({
    ...signature.fields,
    imports: Schema.Array(fieldSchema),
    exports: Schema.optional(Schema.Array(fieldSchema)),
});
const decode = Schema.decodeUnknownSync(moduleInterfaceSchema);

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
    const values: ModuleField[] = [];
    for (const field of fields) {
        if (names.has(field.name)) throw new TypeError("Duplicate module field " + field.name);
        names.add(field.name);
        const { type } = field;
        if (type.kind === "egressReference" && type.value.egress !== field.name)
            throw new TypeError("Mismatched egress name.");
        if (field.limits) {
            if (type.kind !== "egressReference")
                throw new TypeError("Egress limits require an egress input.");
            checkedEgressLimits(field.limits);
        }
        if ((field.range !== undefined || field.contract !== undefined) && type.kind !== "ontologyReference")
            throw new TypeError("A module contract requires an ontology input.");
        if (field.module) {
            const target = moduleFields(field.module, "exports").fields;
            const output = target[0];
            if (
                target.length !== 1 ||
                output?.type.kind !== "ontologyReference" ||
                type.kind !== "ontologyReference" ||
                output.type.value.ontology !== type.value.ontology ||
                output.contract !== field.contract ||
                output.range !== field.range
            )
                throw new TypeError("Mismatched module interface.");
            moduleFields(field.module, "imports");
        }
        if (type.kind === "ontologyReference" || type.kind === "egressReference") continue;
        if (
            [...handleTypes(type, types)].some(
                (t) =>
                    t.kind === "egressReference" ||
                    t.kind === "ontologyReference" ||
                    t.kind === "subscription"
            )
        )
            throw new TypeError("Declare each capability as its own module field.");
        values.push(field);
    }
    const verify = Schema.decodeUnknownOption(Schema.toType(compileEffectStruct(scope, values)), {
        onExcessProperty: "error",
    });
    return { fields, names, values, verify };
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
