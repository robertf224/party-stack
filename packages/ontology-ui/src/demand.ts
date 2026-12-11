import { isCommandsValue, screenQueries } from "./document.js";
import { resolveLink } from "./links.js";
import type { ScreenDocument } from "./document.js";
import type { Expression, OntologyIR, Query, QuerySelection } from "@party-stack/ontology-spec";

/** What one object type contributes to a screen's demand. */
export interface ObjectTypeDemand {
    /** Properties read anywhere: filters, order, keys, selections. `*` when a whole row is selected. */
    readonly properties: readonly string[];
    /** Links followed from this type. */
    readonly links: readonly string[];
}

/** One root query's shape, for prefetching, pinning and cost estimates. */
export interface QueryDemand {
    readonly name: string;
    readonly ontology?: string;
    readonly objectType: string;
    readonly cardinality: "one" | "many";
    readonly grouped: boolean;
    /** The page limit, when the query is windowed. A virtualized list raises it as it scrolls. */
    readonly limit?: number;
    /** Inputs the query reads; prefetching it needs their values. */
    readonly inputs: readonly string[];
}

/**
 * Everything a screen can read and do, computed from the document alone, before it renders: the
 * object types, properties and links its queries read, the actions it can run and the screens it
 * can open. Hosts use it to prefetch, pin offline data, ask for consent and check scenario
 * coverage.
 */
export interface ScreenDemand {
    /** Keyed by ontology (`""` for the main one), then object type. */
    readonly objectTypes: Readonly<Record<string, Readonly<Record<string, ObjectTypeDemand>>>>;
    readonly queries: readonly QueryDemand[];
    readonly actions: readonly { readonly ontology?: string; readonly action: string }[];
    readonly screens: readonly string[];
    readonly inputs: readonly string[];
}

type Ontologies = Readonly<Record<string, Pick<OntologyIR, "linkTypes" | "objectTypes">>>;

export function analyzeDemand(document: ScreenDocument, ontologies: Ontologies): ScreenDemand {
    const objectTypes = new Map<string, Map<string, { properties: Set<string>; links: Set<string> }>>();
    const entry = (ontology: string, objectType: string) => {
        let types = objectTypes.get(ontology);
        if (!types) objectTypes.set(ontology, (types = new Map()));
        let demand = types.get(objectType);
        if (!demand) types.set(objectType, (demand = { properties: new Set(), links: new Set() }));
        return demand;
    };
    const queries: QueryDemand[] = [];

    const visitQuery = (
        query: Query,
        parents: ReadonlyMap<string, { ontology: string; objectType: string }>,
        inputs: Set<string>
    ): { ontology: string; objectType: string } => {
        const source = query.from.source;
        let ontology = source.ontology ?? "";
        let objectType: string;
        if (source.related) {
            const parent = bindingOf(source.related.source, parents);
            if (!parent) throw new Error("A related source follows a link from an enclosing row.");
            ontology = parent.ontology;
            const ir = ontologies[ontology];
            if (!ir) throw new Error(`Unknown ontology ${JSON.stringify(ontology)}.`);
            objectType = resolveLink(ir, parent.objectType, source.related.link).to;
            entry(ontology, parent.objectType).links.add(source.related.link);
        } else {
            if (!source.objectType) throw new Error("A query reads an object type or a link.");
            objectType = source.objectType;
        }
        const row = { ontology, objectType };
        entry(ontology, objectType);
        const scope = new Map(parents).set(query.from.binding, row);
        const expressions = [
            query.where,
            ...(query.orderBy ?? []).map((order) => order.expression),
            ...(query.groupBy?.keys ?? []).map((key) => key.expression),
        ];
        for (const expression of expressions) if (expression) visitExpression(expression, scope, inputs);
        for (const selection of query.select) visitSelection(selection, scope, inputs);
        return row;
    };
    const visitSelection = (
        selection: QuerySelection,
        scope: ReadonlyMap<string, { ontology: string; objectType: string }>,
        inputs: Set<string>
    ) => {
        switch (selection.kind) {
            case "field":
                return visitExpression(selection.value.expression, scope, inputs);
            case "sub":
                visitQuery(selection.value.query, scope, inputs);
                return;
            case "selectCase":
                for (const branch of selection.value.branches) {
                    visitExpression(branch.condition, scope, inputs);
                    branch.select.forEach((s) => visitSelection(s, scope, inputs));
                }
                selection.value.else?.forEach((s) => visitSelection(s, scope, inputs));
        }
    };
    const visitExpression = (
        expression: Expression,
        scope: ReadonlyMap<string, { ontology: string; objectType: string }>,
        inputs: Set<string>
    ) => {
        if (expression.kind === "inputReference") {
            inputs.add(expression.value.name);
            return;
        }
        if (expression.kind === "getAt") {
            const row = bindingOf(expression.value.source, scope);
            const property = expression.value.path[0];
            if (row && property) {
                entry(row.ontology, row.objectType).properties.add(property);
                return;
            }
        }
        if (expression.kind === "localReference") {
            const row = scope.get(expression.value.name);
            if (row) entry(row.ontology, row.objectType).properties.add("*");
            return;
        }
        if (expression.kind === "related") {
            const row = bindingOf(expression.value.source, scope);
            if (row) entry(row.ontology, row.objectType).links.add(expression.value.link);
        }
        if (expression.kind === "exists") {
            visitQuery(expression.value.query, scope, inputs);
            return;
        }
        forEachChild(expression, (child) => visitExpression(child, scope, inputs));
    };

    for (const root of screenQueries(document)) {
        const inputs = new Set<string>();
        const row = visitQuery(root.query, new Map(), inputs);
        queries.push({
            name: root.name,
            ...(row.ontology ? { ontology: row.ontology } : {}),
            objectType: row.objectType,
            cardinality: root.cardinality,
            grouped: Boolean(root.query.groupBy),
            ...(root.query.page?.limit !== undefined ? { limit: root.query.page.limit } : {}),
            inputs: [...inputs].sort(),
        });
    }

    const actions = new Map<string, { ontology?: string; action: string }>();
    const screens = new Set<string>();
    const allElements = [
        ...Object.values(document.view.elements),
        ...Object.values(document.components ?? {}).flatMap((component) =>
            Object.values(component.view.elements)
        ),
    ];
    for (const element of allElements) {
        // An action form runs its action on submit.
        const formAction = element.type === "actionForm" ? element.props?.action : undefined;
        if (typeof formAction === "string") {
            const ontology = typeof element.props?.ontology === "string" ? element.props.ontology : undefined;
            actions.set(`${ontology ?? ""}/${formAction}`, {
                ...(ontology ? { ontology } : {}),
                action: formAction,
            });
        }
        for (const value of Object.values(element.props ?? {}))
            if (isCommandsValue(value))
                for (const command of value.$commands) {
                    if (command.kind === "runAction")
                        actions.set(`${command.ontology ?? ""}/${command.action}`, {
                            ...(command.ontology ? { ontology: command.ontology } : {}),
                            action: command.action,
                        });
                    if (command.kind === "navigate") screens.add(command.screen);
                }
    }

    return {
        objectTypes: Object.fromEntries(
            [...objectTypes].map(([ontology, types]) => [
                ontology,
                Object.fromEntries(
                    [...types].map(([name, demand]) => [
                        name,
                        { properties: [...demand.properties].sort(), links: [...demand.links].sort() },
                    ])
                ),
            ])
        ),
        queries,
        actions: [...actions.values()],
        screens: [...screens].sort(),
        inputs: [...document.params.map((p) => p.name), ...document.state.map((s) => s.name)],
    };
}

const bindingOf = <T>(expression: Expression, scope: ReadonlyMap<string, T>): T | undefined =>
    expression.kind === "localReference" ? scope.get(expression.value.name) : undefined;

/** Calls `visit` with each direct child expression. */
export function forEachChild(expression: Expression, visit: (child: Expression) => void): void {
    const walk = (value: unknown): void => {
        if (Array.isArray(value)) return value.forEach(walk);
        if (value === null || typeof value !== "object") return;
        if ("kind" in value && "value" in value && typeof value.kind === "string") {
            visit(value as Expression);
            return;
        }
        Object.values(value).forEach(walk);
    };
    if (expression.kind === "literal") return;
    walk(expression.value);
}

/** The inputs a query reads, at any depth: what its result depends on besides the data. */
export function queryInputs(query: Query): string[] {
    const names = new Set<string>();
    const walk = (value: unknown): void => {
        if (Array.isArray(value)) return value.forEach(walk);
        if (value === null || typeof value !== "object") return;
        const node = value as { kind?: unknown; value?: { name?: unknown } };
        if (node.kind === "inputReference" && typeof node.value?.name === "string")
            names.add(node.value.name);
        else if (node.kind !== "literal") Object.values(value).forEach(walk);
    };
    walk(query);
    return [...names].sort();
}
