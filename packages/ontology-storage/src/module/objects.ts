import { usesActionState } from "@party-stack/ontology-spec";
import {
    SubscriptionDefinitionSchema,
    compileEffectStruct,
    validateSubscription,
} from "@party-stack/ontology-spec/effect";
import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { handleTypes, resolveType, unwrapType } from "@party-stack/ontology-spec/utils";
import { Schema } from "effect";
import { objectFor } from "./actions.js";
import type { Key } from "../model.js";
import type {
    SubscriptionDefinition,
    ReleaseManifest,
    OntologyIR,
    ObjectGroup,
    ModuleObjects,
} from "@party-stack/ontology-spec";

export interface ModuleObject {
    /** Absent for objects owned directly by this ontology. */
    readonly target?: OntologyIR;
    readonly objectType: string;
    readonly key: Key;
    readonly properties: Record<string, unknown>;
    readonly subscriptions: Readonly<Record<string, SubscriptionDefinition>>;
}
type Rows = Record<string, Record<string, unknown>[]>;
const decode = Schema.decodeUnknownSync(SubscriptionDefinitionSchema, { onExcessProperty: "error" });

/** One interpretation at every target, before reading credentials or writing
 * state. A module supplies values and resource definitions, never live IDs. */
export function moduleObjects({
    ontology: ir,
    objects,
}: Pick<ReleaseManifest, "ontology" | "objects">): ModuleObject[] {
    if (!objects) return [];
    const result: ModuleObject[] = [];
    const groups: readonly ObjectGroup[] = Array.isArray(objects) ? objects : [{ values: objects }];
    // Independent modules can contribute to one target. Validate all its rows
    // together so a key collision cannot replace a subscription owner.
    const targets = new Map<string | undefined, { ontology?: OntologyIR; values: Rows }>();
    for (const { ontology: target, values } of groups) {
        if (target && (!target.id?.trim() || target.id === ir.id))
            throw new TypeError("Expected a distinct system ontology ID.");
        let batch = targets.get(target?.id);
        if (!batch) {
            batch = { ontology: target, values: Object.create(null) as Rows };
            targets.set(target?.id, batch);
        } else if (!equalValues(batch.ontology, target)) {
            throw new TypeError("Conflicting managed object contracts for " + target?.id);
        }
        for (const [name, rows] of Object.entries(values)) {
            if (!Array.isArray(rows)) throw new TypeError("Expected managed objects for " + name);
            const list = (batch.values[name] ??= []);
            for (const row of rows) list.push(row);
        }
    }
    for (const { ontology: target, values } of targets.values()) {
        for (const object of readObjects(target ?? ir, values, ir))
            result.push(target ? { ...object, target } : object);
    }
    return result;
}
function readObjects(ir: OntologyIR, objects: ObjectGroup["values"], domain: OntologyIR) {
    const result: ModuleObject[] = [];
    const types = new Map(ir.types.map((t) => [t.name, t.type]));
    for (const [name, rows] of Object.entries(objects)) {
        const type = ir.objectTypes.find((t) => t.name === name);
        if (!type) throw new TypeError("Expected declarations for a known object type: " + name);
        const properties = type.properties.filter((p) => !Array.from(handleTypes(p.type, types)).length);
        const resources = type.properties.filter((p) => !properties.includes(p));
        const parse = Schema.decodeUnknownSync(Schema.toEncoded(compileEffectStruct(ir, properties)), {
            onExcessProperty: "error",
        });
        const seen = new Set<Key>();
        for (const row of rows) {
            const values = { ...row };
            const subscriptions: Record<string, SubscriptionDefinition> = Object.create(null);
            for (const property of resources) {
                const { isOptional, type: inner } = unwrapType(resolveType(ir, property.type));
                const value = values[property.name];
                delete values[property.name];
                if (isOptional && value === undefined) continue;
                if (resolveType(ir, inner).kind !== "subscription")
                    throw new TypeError("Only a direct subscription property can allocate a managed handle.");
                try {
                    const definition = decode(value);
                    const plan = validateSubscription(domain, definition);
                    subscriptions[property.name] =
                        "key" in plan && "query" in definition && definition.kind !== "once"
                            ? { ...definition, key: plan.key }
                            : definition;
                } catch (cause) {
                    throw new TypeError(`Invalid subscription for ${name}.${property.name}.`, { cause });
                }
            }
            const parsed = parse(values);
            const key = parsed[type.primaryKey];
            if (
                (typeof key !== "string" && typeof key !== "number") ||
                (typeof key === "string" && !key.trim()) ||
                seen.has(key)
            )
                throw new TypeError("Expected a unique, stable primary key for each managed object.");
            seen.add(key);
            result.push({ objectType: name, key, properties: parsed, subscriptions });
        }
    }
    return result;
}

/** Preserve target contracts in the release hash without exposing them in
 * the client's ontology or importing them into a function environment. */
export function canonicalObjects(
    manifest: Pick<ReleaseManifest, "ontology" | "objects">
): ModuleObjects | undefined {
    const groups = new Map<OntologyIR | undefined, Rows>();
    for (const row of moduleObjects(manifest)) {
        let batch = groups.get(row.target);
        if (!batch) {
            batch = Object.create(null) as Rows;
            groups.set(row.target, batch);
        }
        (batch[row.objectType] ??= []).push({ ...row.properties, ...row.subscriptions });
    }
    if (groups.size === 0) return;
    if (groups.size === 1 && groups.has(undefined)) return groups.get(undefined)!;
    return [...groups].map(([ontology, values]) => (ontology ? { ontology, values } : { values }));
}

/** A delivery is addressed by the actual slot that owns its handle. */
export function moduleSubscriptions(manifest: Pick<ReleaseManifest, "ontology" | "objects">) {
    return moduleObjects(manifest).flatMap(({ objectType, key, subscriptions, target }) =>
        Object.entries(subscriptions).map(([property, definition]) => ({
            ...(target && { ontology: target.id }),
            objectType,
            key,
            property,
            definition,
        }))
    );
}

/** An explicit lifecycle selects the allowed operations. Otherwise infer only a
 * unique transparent write. A prediction cannot prove what an override does. */
export function planObjectAction(
    manifest: ReleaseManifest,
    target: Pick<ModuleObject, "objectType" | "key">,
    operation: "createObject" | "updateObject" | "deleteObject",
    properties: Record<string, unknown> = {},
    subscriptions: ModuleObject["subscriptions"] = {}
) {
    const { objectType, key } = target;
    const object = manifest.ontology.objectTypes.find((t) => t.name === objectType);
    if (!object) throw new TypeError("Unknown managed object type " + objectType);
    const purpose = { createObject: "create", updateObject: "update", deleteObject: "delete" } as const;
    const declared = object.lifecycle?.[purpose[operation]];
    if (object.lifecycle && !declared)
        throw new TypeError("No " + purpose[operation] + " action declared for " + objectType);
    const matches: { name: string; parameters: Record<string, unknown> }[] = [];
    for (const action of manifest.ontology.actionTypes) {
        if (declared && action.name !== declared) continue;
        const handlers = manifest.implementation?.actionTypes;
        const implementation =
            handlers && Object.hasOwn(handlers, action.name) ? handlers[action.name] : undefined;
        if (
            implementation ||
            action.program?.edits.length !== 1 ||
            action.program.edits[0]?.kind === "if" ||
            action.program.edits[0]?.kind === "forEach"
        ) {
            if (
                !declared ||
                implementation?.kind === "private" ||
                implementation?.kind === "external" ||
                usesActionState(implementation)
            )
                continue;
            // An opaque implementation explicitly opted into the lifecycle.
            // Properties map by name. A single reference supplies the key for
            // edits. The installer verifies the final object before commit.
            const parameters: Record<string, unknown> = { ...properties, ...subscriptions };
            if (operation !== "createObject") {
                const refs = action.parameters.filter((p) => {
                    const type = resolveType(manifest.ontology, p.type);
                    return (
                        type.kind === "objectReference" &&
                        type.value.objectType === objectType &&
                        !Object.hasOwn(parameters, p.name)
                    );
                });
                if (refs.length !== 1) continue;
                parameters[refs[0]!.name] = key;
            }
            if (
                action.parameters.length === Object.keys(parameters).length &&
                action.parameters.every((p) => Object.hasOwn(parameters, p.name))
            )
                matches.push({ name: action.name, parameters });
            continue;
        }
        const step = action.program.edits[0]!;
        if (step.kind !== operation || objectFor(action, step) !== objectType) continue;
        const parameters: Record<string, unknown> = Object.create(null);
        if (step.kind !== "createObject") parameters[step.value.object.name] = key;
        const remaining = new Set([...Object.keys(properties), ...Object.keys(subscriptions)]);
        const omitted = new Set<string>();
        if (
            step.kind !== "deleteObject" &&
            !step.value.values.every(({ property, value }) => {
                if (property.length !== 1) return false;
                const field = property[0]!;
                const allocate = value.kind === "subscribe";
                if (allocate !== Object.hasOwn(subscriptions, field)) return false;
                const input = value.kind === "subscribe" ? value.value.expression : value;
                if (
                    input.kind !== "inputReference" ||
                    Object.hasOwn(parameters, input.value.name) ||
                    omitted.has(input.value.name)
                )
                    return false;
                if (!remaining.delete(field)) {
                    // An absent optional input can create an absent property. It
                    // cannot stand for a partial update or skip a default.
                    const parameter = action.parameters.find((p) => p.name === input.value.name);
                    const target = object.properties.find((p) => p.name === field);
                    if (
                        operation !== "createObject" ||
                        allocate ||
                        !parameter ||
                        parameter.defaultValue ||
                        !target ||
                        resolveType(manifest.ontology, parameter.type).kind !== "optional" ||
                        resolveType(manifest.ontology, target.type).kind !== "optional"
                    )
                        return false;
                    omitted.add(parameter.name);
                    return true;
                }
                parameters[input.value.name] = allocate ? subscriptions[field] : properties[field];
                return true;
            })
        )
            continue;
        if (
            remaining.size ||
            action.parameters.some((p) => !Object.hasOwn(parameters, p.name) && !omitted.has(p.name))
        )
            continue;
        matches.push({ name: action.name, parameters });
    }
    if (matches.length !== 1)
        throw new TypeError("Expected one compatible " + operation + " action for " + objectType + ".");
    return matches[0]!;
}
