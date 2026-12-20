import { defineModule, objectTypeId, validate } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import {
    resolveQuerySources,
    selectedProperty,
    validateQueryDocument,
} from "@party-stack/ontology-spec/query/ir";
import { Schema } from "effect";
import { ontologyDefinitionSignature } from "../definition.js";
import { field, type Query } from "../model.js";
import { validateField } from "../ontology/fields.js";
import { mapFilterFields } from "../query/filter.js";
import { planActions } from "./actions.js";
import { compileFields, named, requireKeys } from "./fields.js";
import type { ActionUpgrade } from "./actions.js";
import type { FieldPlan, Values } from "./fields.js";
import type {
    OntologyIR,
    OntologyModule,
    OntologyRevision,
    QueryDocument,
    OntologyTransition,
    ObjectTypeDef,
} from "@party-stack/ontology-spec";

export interface ObjectUpgrade {
    readonly source: ObjectTypeDef;
    readonly target: ObjectTypeDef;
    readonly fields: FieldPlan;
    readonly forward: (row: Values) => Values;
    readonly backward?: (row: Values) => Values;
}
export interface UpgradeStep {
    readonly id: string;
    readonly from: OntologyRevision;
    readonly to: OntologyRevision;
    readonly objects: ReadonlyMap<string, ObjectUpgrade>;
    readonly actions: ReadonlyMap<string, ActionUpgrade>;
    readonly added: readonly string[];
    readonly removed: readonly string[];
    readonly rewrites: readonly string[];
}

function checkRevision(revision: OntologyRevision) {
    const { ontology: ir } = revision;
    if (!revision.revision) throw new Error("A revision must have a non-empty identity.");
    const result = validate(ir);
    if (result.kind === "err")
        throw new TypeError(`Invalid revision ${revision.revision}: ${result.value[0]!.message}`);
    ontologyDefinitionSignature(ir);
    named(ir.types, "types");
    named(ir.functions, "functions");
    named(ir.actionTypes, "actions");
    named(ir.objectTypes, "objects");
    for (const object of ir.objectTypes) named(object.properties, object.name);
}

function checkRequirements(module: OntologyModule) {
    const { ontology: ir, implementation } = module;
    const objects = named(ir.objectTypes, "objects");
    const names = new Set<string>();
    for (const index of module.indexes ?? []) {
        const object = objects.names.get(index.objectType);
        if (!object || !index.name || names.has(index.name))
            throw new Error(`Unknown object or duplicate index "${index.name}".`);
        names.add(index.name);
        if (!["ordered", "membership", "size"].includes(index.kind))
            throw new Error(`Unsupported index kind for "${index.name}".`);
        const properties = index.kind === "ordered" ? index.properties : [index.property];
        if (!properties.length || new Set(properties).size !== properties.length)
            throw new Error("An index requires distinct fields.");
        for (const property of properties)
            validateField(
                ir,
                { definition: object, name: object.name },
                field(property),
                index.kind === "membership" ? true : index.kind === "size" ? "size" : false
            );
    }
    if (implementation) {
        if (!implementation.id) throw new Error("An implementation must have an immutable identity.");
        const functions = named(ir.functions, "functions");
        const bindings = implementation.functions ?? {};
        requireKeys(functions.names, Object.keys(bindings), "function");
        const specified = (value: unknown) => typeof value === "string" && !!value.trim();
        for (const fn of ir.functions) {
            const binding = Object.hasOwn(bindings, fn.name) ? bindings[fn.name] : undefined;
            if (
                !binding ||
                typeof binding !== "object" ||
                ("external" in binding
                    ? !specified(binding.external) || "artifact" in binding || "export" in binding
                    : !specified(binding.artifact) || !specified(binding.export))
            )
                throw new Error(`Missing or ambiguous function binding "${fn.name}".`);
        }
    }
}

function objectUpgrade(
    edge: OntologyTransition,
    after: OntologyIR,
    source: ObjectTypeDef,
    target: ObjectTypeDef
): ObjectUpgrade {
    const before = edge.from.ontology;
    const fields = compileFields({
        before,
        after,
        source: source.properties,
        target: target.properties,
        scope: target.name,
        transforms: edge.rows && Object.hasOwn(edge.rows, target.name) ? edge.rows[target.name] : undefined,
        drop:
            edge.dropProperties && Object.hasOwn(edge.dropProperties, source.name)
                ? edge.dropProperties[source.name]
                : undefined,
    });
    if (fields.paths.get(source.primaryKey) !== target.primaryKey)
        throw new Error(
            `Changing the primary key of ${source.name} requires an explicit reference and collision plan.`
        );
    const validateRow = (ir: OntologyIR, name: string) =>
        Schema.decodeUnknownSync(Schema.toEncoded(compileEffectSchemas(ir).objectSchemas[name]!), {
            onExcessProperty: "error",
        });
    const old = validateRow(before, source.name),
        current = validateRow(after, target.name);
    const backward = fields.backward;
    return {
        source,
        target,
        fields,
        forward: (row) => current(fields.forward(old(row))),
        ...(backward && { backward: (row: Values) => old(backward(row)) }),
    };
}

function compileStep(edge: OntologyTransition, to: OntologyRevision): UpgradeStep {
    const before = edge.from.ontology,
        after = to.ontology;
    const source = named(before.objectTypes, "objects"),
        target = named(after.objectTypes, "objects");
    const removed = new Set(edge.dropObjects ?? []);
    const objects = new Map<string, ObjectUpgrade>();
    const rewrites: string[] = [];
    const added: string[] = [];
    requireKeys(source.names, [...removed], "retired object");
    for (const object of before.objectTypes) {
        const dest = target.ids.get(objectTypeId(object));
        if (!dest) {
            if (!removed.has(object.name))
                throw new Error(`${object.name} would be discarded. Retire it explicitly.`);
            continue;
        }
        if (removed.has(object.name)) throw new Error(`${object.name} is both preserved and retired.`);
        const upgrade = objectUpgrade(edge, after, object, dest);
        objects.set(object.name, upgrade);
        if (object.name !== dest.name || upgrade.fields.rewrites) rewrites.push(object.name);
    }
    for (const object of after.objectTypes)
        if (!source.ids.has(objectTypeId(object))) added.push(object.name);
    requireKeys(objects, Object.keys(edge.dropProperties ?? {}), "source object");
    requireKeys(
        new Map([...objects.values()].map((o) => [o.target.name, o])),
        Object.keys(edge.rows ?? {}),
        "target object"
    );
    const actions = planActions(edge, after, objects);
    return { id: edge.id, from: edge.from, to, objects, actions, added, removed: [...removed], rewrites };
}

export interface UpgradePlan {
    readonly module: OntologyModule;
    readonly from: OntologyRevision;
    readonly steps: readonly UpgradeStep[];
    /** Translate an old row to the target. Only explicit object retirement returns undefined. */
    readonly row: (objectType: string, value: Values) => { objectType: string; value: Values } | undefined;
    /** Old reads are available only on paths with a proved reverse projection. */
    readonly view: (objectType: string) => { objectType: string; read: (row: Values) => Values } | undefined;
    readonly action: (
        actionType: string,
        parameters: Values
    ) => { actionType: string; parameters: Values; explicit: boolean };
    /** Translate a whole-object demand only where every compared value and its ordering survive.
     * Offset, limit and keyset boundaries then retain their original meaning. */
    readonly selection: (
        objectType: string,
        query?: Query
    ) => { objectType: string; query: Query } | undefined;
    /** Translate demand and every nested window. Entity grants follow renamed
     * fields while ordinary projections retain their output aliases. */
    readonly demand: (document: QueryDocument, mode?: "projection" | "entity") => QueryDocument;
    readonly property: (
        objectType: string,
        path: readonly string[]
    ) => { objectType: string; path: string[] } | undefined;
}

/** Dry-run the entire lineage. A revision name is insufficient evidence of ancestry.
 * The retained definition must agree, including identities omitted by a wire-only hash. */
export function planUpgrade(request: OntologyModule, installed: OntologyRevision): UpgradePlan {
    const module = defineModule(request);
    const edges = module.transitions ?? [];
    const revisions = [
        ...edges.map((edge) => edge.from),
        { revision: module.revision, ontology: module.ontology },
    ];
    if (new Set(revisions.map((r) => r.revision)).size !== revisions.length)
        throw new Error("Duplicate revision in module history.");
    if (edges.some((e) => !e.id) || new Set(edges.map((e) => e.id)).size !== edges.length)
        throw new Error("A transition must have a unique, non-empty operation ID.");
    const start = revisions.findIndex((r) => r.revision === installed.revision);
    if (start < 0) throw new Error(`No upgrade path from ${installed.revision}.`);
    const from = revisions[start]!;
    if (ontologyDefinitionSignature(installed.ontology) !== ontologyDefinitionSignature(from.ontology))
        throw new Error(`Definition drift at ${installed.revision}.`);
    for (const revision of revisions) checkRevision(revision);
    checkRequirements(module);
    const steps = edges.map((edge, i) => compileStep(edge, revisions[i + 1]!)).slice(start);
    const previous = named(from.ontology.objectTypes, "objects");
    const pathFor = (name: string) => {
        if (!previous.names.has(name)) throw new Error(`Unknown source object ${name}.`);
        const path: ObjectUpgrade[] = [];
        for (const step of steps) {
            const row = step.objects.get(name);
            if (!row) return;
            path.push(row);
            name = row.target.name;
        }
        return { name, path };
    };
    const property: UpgradePlan["property"] = (objectType, path) => {
        const result = pathFor(objectType);
        if (!result || !path.length) return;
        let property = path[0]!;
        for (const row of result.path) {
            const next = row.fields.paths.get(property);
            if (!next) return;
            property = next;
        }
        return { objectType: result.name, path: [property, ...path.slice(1)] };
    };
    return {
        module,
        from,
        steps,
        row(objectType, value) {
            const result = pathFor(objectType);
            if (!result) return;
            for (const row of result.path) value = row.forward(value);
            return { objectType: result.name, value };
        },
        view(objectType) {
            const result = pathFor(objectType);
            if (!result || result.path.some((row) => !row.backward)) return;
            const path = result.path.reverse();
            return {
                objectType: result.name,
                read(value) {
                    for (const row of path) value = row.backward!(value);
                    return value;
                },
            };
        },
        selection(objectType, query = {}) {
            const result = pathFor(objectType);
            if (!result) return;
            let valid = true;
            const translate = (path: readonly string[]) => {
                const target = property(objectType, path);
                if (!target) valid = false;
                return target?.path ?? path;
            };
            const translated = {
                ...query,
                ...(query.where && { where: mapFilterFields(query.where, translate) }),
                ...(query.orderBy && {
                    orderBy: query.orderBy.map((by) => ({
                        ...by,
                        field: { ...by.field, path: translate(by.field.path) },
                    })),
                }),
            };
            if (valid) return { objectType: result.name, query: translated };
        },
        demand(document, mode = "projection") {
            const issues = validateQueryDocument(from.ontology, document, { mode });
            if (issues.length) throw new TypeError(issues[0]!.message);
            const adapted = resolveQuerySources(from.ontology, document, undefined, {
                target: module.ontology,
                selection: (name, mapped) =>
                    mode === "entity" ? (selectedProperty(mapped)?.property ?? name) : name,
                source(source) {
                    const target = pathFor(source.objectType);
                    if (!target || source.ontology)
                        throw new Error("A demand source was retired or is external.");
                    return { ...source, objectType: target.name };
                },
                path(source, path) {
                    const target = property(source.objectType, path);
                    if (!target || source.ontology)
                        throw new Error("An old filter or ordering has no compatible field.");
                    return target.path;
                },
            });
            const errors = validateQueryDocument(module.ontology, adapted, { mode });
            if (errors.length) throw new TypeError(errors[0]!.message);
            return adapted;
        },
        property,
        action(actionType, parameters) {
            let explicit = true;
            if (!from.ontology.actionTypes.some((a) => a.name === actionType))
                throw new Error(`Unknown source action ${actionType}.`);
            for (const step of steps) {
                const action = step.actions.get(actionType);
                if (!action || action.kind === "blocked")
                    throw new Error(`${actionType}: ${action?.reason ?? "Unknown action."}`);
                parameters = action.translate(parameters);
                actionType = action.target;
                explicit &&= action.kind === "explicit";
            }
            return { actionType, parameters, explicit };
        },
    };
}
