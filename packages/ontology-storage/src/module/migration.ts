import { projectRecord } from "@party-stack/ontology-spec/query";
import {
    field,
    resolveQuerySources,
    selectField,
    sub,
    validateQueryDocument,
} from "@party-stack/ontology-spec/query/ir";
import { componentRevision } from "./components.js";
import { fingerprint, schemaRevision } from "./identity.js";
import { compileUpgradePlan } from "./plan.js";
import type { UpgradeStep } from "./plan.js";
import type {
    OntologyIR,
    ComponentHistories,
    OntologyRevision,
    OntologyMigration,
    OntologyDefinition,
    QueryDocument,
    RecordExpression,
} from "@party-stack/ontology-spec";
import type { Expr, Ref } from "@party-stack/ontology-spec/query";
import type { date, timestamp } from "@party-stack/ontology-spec/values";

type Source<O extends OntologyIR> =
    | O
    | { readonly ontology: O; readonly revision?: string; readonly components?: ComponentHistories };
type Model<O> = O extends { readonly Type: infer M extends OntologyDefinition } ? M : OntologyDefinition;
type Output<T> =
    | Expr<T, "row">
    | (T extends string | number | boolean | null | undefined | date | timestamp
          ? T
          : T extends readonly unknown[]
            ? never
            : T extends object
              ? Projection<T>
              : never);
type Projection<T> = { [K in keyof T]: Output<T[K]> };
type Transforms<Before, After> = {
    readonly [K in keyof Before]?:
        | false
        | ((
              source: Ref<Before[K]>
          ) => K extends keyof After ? Projection<After[K]> : Record<string, unknown>);
};
type ObjectsOf<O extends OntologyDefinition> = {
    [K in keyof O["objectTypes"]]: O["objectTypes"][K]["properties"];
};
type ParametersOf<O extends OntologyDefinition> = {
    [K in keyof O["actionTypes"]]: O["actionTypes"][K]["parameters"];
};
export interface MigrationOptions<Before extends OntologyDefinition, After extends OntologyDefinition> {
    readonly objects?: Transforms<ObjectsOf<Before>, ObjectsOf<After>>;
    readonly actions?: Transforms<ParametersOf<Before>, ParametersOf<After>>;
}
export function revisionOf<O extends OntologyIR>(
    source: Source<O>
): OntologyRevision & { readonly ontology: O } {
    const { ontology, revision } = "ontology" in source ? source : { ontology: source, revision: undefined };
    const components = "components" in source ? source.components : undefined;
    return {
        ontology,
        revision:
            revision ?? (components ? componentRevision(components, ontology) : schemaRevision(ontology)),
    };
}

/** Infer identity-preserving edits. Project only records that need a conversion,
 * a default, removal, or an explicit assertion of action compatibility.
 * Functions run once, against typed references. Only expression IR survives. */
export function generateMigration<Before extends OntologyIR, After extends OntologyIR>(
    source: Source<Before>,
    target: Source<After>,
    options: MigrationOptions<Model<NoInfer<Before>>, Model<NoInfer<After>>> = {}
): OntologyMigration {
    const from = revisionOf(source),
        dest = revisionOf(target);
    const to = schemaRevision(dest.ontology);
    const lower = <T extends { name: string }>(
        entries: Readonly<Record<string, false | undefined | ((row: never) => Record<string, unknown>)>>,
        types: readonly T[],
        fields: (item: T) => readonly { name: string }[]
    ) => {
        const byName = new Map(types.map((item) => [item.name, item]));
        const result = new Map<string, RecordExpression | false>();
        for (const [name, projection] of Object.entries(entries)) {
            const item = byName.get(name);
            if (!item) throw new TypeError("Unknown migration source " + name + ".");
            if (projection === undefined) throw new TypeError("Missing projection for " + name + ".");
            // Each callback accepts the row for its own key, erased by Object.entries.
            result.set(
                name,
                projection === false ? false : projectRecord(fields(item), (row) => projection(row as never))
            );
        }
        return Object.fromEntries(result);
    };
    const before = from.ontology;
    const migration: OntologyMigration = {
        id: fingerprint([from.revision, dest.revision]),
        from,
        to,
        ...(options.objects && {
            objects: lower(options.objects, before.objectTypes, (item) => item.properties),
        }),
        ...(options.actions && {
            actions: lower(options.actions, before.actionTypes, (item) => item.parameters),
        }),
    };
    // Use the installation compiler for validation, including the key and action proofs.
    const plan = compileUpgradePlan({ ...dest, migrations: [migration] }, from);
    return plan.module.migrations![0]!;
}

/** A normal query on the source schema. It can be filtered, authorized and run
 * before writing any data. A retired type has no result to preview. */
export function previewMigration(
    step: UpgradeStep,
    objectType: string,
    options: { limit?: number } = {}
): QueryDocument {
    const upgrade = step.objects.get(objectType);
    if (!upgrade) throw new TypeError("Unknown or retired migration source " + objectType + ".");
    const binding = "source";
    const document = resolveQuerySources(
        step.from.ontology,
        {
            select: [
                sub(upgrade.target.name, {
                    from: { source: { objectType }, binding },
                    ...(options.limit !== undefined && { page: { limit: options.limit } }),
                    select: Array.from(upgrade.fields.expressions, ([name, expr]) => selectField(name, expr)),
                }),
            ],
        },
        undefined,
        {
            source: (source) => source,
            path: (_, path) => [...path],
            input: (name) => field(binding, name),
        }
    );
    const issues = validateQueryDocument(step.from.ontology, document);
    if (issues.length) throw new TypeError(issues[0]!.message);
    return document;
}
