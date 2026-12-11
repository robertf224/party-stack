import { o as ir } from "@party-stack/ontology-spec";
/**
 * The typed authoring API. Screens are written in TypeScript against an ontology's generated
 * types, and compile to plain JSON documents: the builder runs once, at definition time, and
 * nothing it closes over reaches the document.
 */
import {
    compileQuery,
    exprIr,
    expressionRef,
    inputRef,
    queryBuilder,
} from "@party-stack/ontology-spec/query";
import { UI_FORMAT } from "./document.js";
import type {
    AppDocument,
    AppTab,
    Command,
    ComponentDocument,
    ScreenDocument,
    StateCell,
    UiElement,
    UiValue,
} from "./document.js";
import type { Expression, FieldDef, OntologyDefinition, Query, TypeDef } from "@party-stack/ontology-spec";
import type {
    AnyTypedQuery,
    Expr,
    ExprScope,
    QueryBuilder,
    QueryResult,
    Ref,
    RowRef,
    SelectionResult,
} from "@party-stack/ontology-spec/query";

/** The compatibility date this builder's catalog vocabulary was written against. */
export const COMPATIBILITY_DATE = "2026-12-01";

// Values.

/** A view value: a plain value, or an expression of that type. */
export type Val<T> = T | Expr<T, ExprScope, unknown>;
const hasIr = (value: unknown): value is { readonly [exprIr]: Expression } =>
    typeof value === "object" && value !== null && exprIr in value;

/** A plain value as an IR expression. */
export const lowerExpression = (value: unknown): Expression =>
    hasIr(value) ? value[exprIr] : ir.Expression.literal({ value });

/** A builder value as a document value, recursing into plain objects and arrays. */
const lowerValue = (value: unknown): UiValue | undefined => {
    if (value === undefined) return undefined;
    if (hasIr(value)) return { $expr: value[exprIr] };
    if (isNode(value)) return { $elements: [value as never] } as never;
    if (Array.isArray(value)) {
        if (value.every(isNode)) return { $elements: value as never };
        if (value.every(isCommand)) return { $commands: value as Command[] };
        return value.map((item) => lowerValue(item) ?? null);
    }
    if (isCommand(value)) return { $commands: [value as Command] };
    if (typeof value === "object" && value !== null) {
        if (value instanceof BindTo) return { $bind: value.cell };
        const entries = Object.entries(value).flatMap(([key, item]) => {
            const lowered = lowerValue(item);
            return lowered === undefined ? [] : [[key, lowered] as const];
        });
        return Object.fromEntries(entries);
    }
    return value as UiValue;
};

/** A reference that reads a local binding (a data result or a list row), or a path in one. */
const viewRef = <T>(expression: Expression): Ref<T, never> => expressionRef<T>(expression);

// State and params.

/** A declared input type, with its TypeScript value type. */
export interface InputType<T> {
    readonly type: TypeDef;
    readonly default?: Expression;
    /** Phantom: the value type. */
    readonly "~type"?: T;
    withDefault(value: Val<T>): InputType<T>;
}
const inputType = <T>(type: TypeDef, defaultValue?: Expression): InputType<T> => ({
    type,
    ...(defaultValue ? { default: defaultValue } : {}),
    withDefault: (value) => inputType<T>(type, lowerExpression(value)),
});
/** Input types for params and state. */
export const t = {
    string: () => inputType<string>(ir.string({})),
    optionalString: () => inputType<string | undefined>(ir.optional({ type: ir.string({}) })),
    enum: <const V extends string>(values: readonly V[]) =>
        inputType<V>(
            ir.string({
                constraint: ir.StringConstraint.enum({ options: values.map((value) => ({ value })) }),
            })
        ),
    boolean: () => inputType<boolean>(ir.boolean({})),
    integer: () => inputType<number>(ir.integer({})),
    stringList: () => inputType<string[]>(ir.list({ elementType: ir.string({}) })),
};

type InputRefs<D extends Record<string, InputType<unknown>>> = {
    readonly [K in keyof D]: D[K] extends InputType<infer T>
        ? Expr<T, never, { readonly [N in K]: T }> & StateHandle<T>
        : never;
};
/** A state cell as a reference, plus what binds or sets it. */
interface StateHandle<T> {
    readonly "~cell"?: T;
}
const STATE_CELL: unique symbol = Symbol("ontology-ui.state");
const cellName = (ref: unknown): string => {
    const name = (ref as { [STATE_CELL]?: string })[STATE_CELL];
    if (!name) throw new Error("Bind or set a state cell: pass `state.<name>`.");
    return name;
};
const stateRef = (name: string, type: TypeDef) => {
    const ref = inputRef(name, type as never) as object;
    Object.defineProperty(ref, STATE_CELL, { value: name });
    return ref;
};

class BindTo {
    constructor(readonly cell: string) {}
}
/** The host's clock: the scenario's, in a deterministic host. */
export const now = <T = string>(): Ref<T, never> => viewRef<T>(ir.Expression.now({}));

/**
 * Display text from parts of any type: `template(data.total.count, " issues")`. It lowers to
 * `concat`, which views evaluate leniently: numbers print, missing values are empty. (Queries'
 * `concat` takes strings only; formatting is an open question for the IR.)
 */
export const template = (...parts: readonly Val<unknown>[]): Ref<string, never> =>
    viewRef<string>(ir.Expression.concat({ expressions: parts.map(lowerExpression) }));

/** Two-way binding to a state cell, for inputs. */
export const bind = <T>(cell: Expr<T, never, unknown> & StateHandle<T>): Val<T> =>
    new BindTo(cellName(cell)) as never;

// Commands.

const COMMAND: unique symbol = Symbol("ontology-ui.command");
const isCommand = (value: unknown): boolean =>
    typeof value === "object" && value !== null && COMMAND in value;
const command = (value: Command): Command => {
    Object.defineProperty(value, COMMAND, { value: true });
    return value;
};
const lowerRecord = (record: Readonly<Record<string, unknown>> = {}) =>
    Object.fromEntries(Object.entries(record).map(([key, value]) => [key, lowerExpression(value)]));

export const navigate = (
    screen: string,
    params?: Readonly<Record<string, unknown>>,
    options: { readonly transition?: { readonly name: string; readonly key: Val<unknown> } } = {}
): Command =>
    command({
        kind: "navigate",
        screen,
        ...(params ? { params: lowerRecord(params) } : {}),
        ...(options.transition
            ? { transition: { name: options.transition.name, key: lowerExpression(options.transition.key) } }
            : {}),
    });
export const back = (): Command => command({ kind: "back" });
export const setState = <T>(cell: Expr<T, never, unknown> & StateHandle<T>, value: Val<T>): Command =>
    command({ kind: "setState", cell: cellName(cell), value: lowerExpression(value) });
export const runAction = (
    action: string,
    parameters: Readonly<Record<string, unknown>>,
    options: { readonly ontology?: string; readonly confirm?: string } = {}
): Command =>
    command({
        kind: "runAction",
        action,
        parameters: lowerRecord(parameters),
        ...(options.ontology ? { ontology: options.ontology } : {}),
        ...(options.confirm ? { confirm: options.confirm } : {}),
    });
export const openSheet = (sheet: string): Command => command({ kind: "openSheet", sheet });
export const closeSheet = (): Command => command({ kind: "closeSheet" });
export const submitForm = (): Command => command({ kind: "submitForm" });

// Elements.

const NODE: unique symbol = Symbol("ontology-ui.node");
/** An element before it is flattened into the document's ID-keyed tree. */
export interface Node {
    readonly [NODE]: true;
    readonly type: string;
    readonly props: Readonly<Record<string, unknown>>;
    readonly children: readonly Node[];
    readonly id?: string;
    readonly visible?: Expression;
    readonly fallback?: Node;
    /** For a `component` element: the component it renders, collected into the screen. */
    readonly component?: ComponentDocument;
}
const isNode = (value: unknown): value is Node =>
    typeof value === "object" && value !== null && NODE in value;

/** A catalog element. Catalog helpers below wrap it with typed props. */
export const element = (
    type: string,
    props: Readonly<Record<string, unknown>> = {},
    children: readonly (Node | false | null | undefined)[] = [],
    options: { readonly id?: string; readonly fallback?: Node } = {}
): Node => ({
    [NODE]: true,
    type,
    props,
    children: children.filter(isNode),
    ...(options.id ? { id: options.id } : {}),
    ...(options.fallback ? { fallback: options.fallback } : {}),
});
/** Renders `node` only while `condition` holds. */
export const when = (condition: Val<boolean | undefined>, node: Node): Node => ({
    ...node,
    visible: lowerExpression(condition),
});
/** Gives a node a stable ID, so commands can name it (sheets) and documents diff cleanly. */
export const withId = (id: string, node: Node): Node => ({ ...node, id });
/** Renders `fallback` on hosts whose catalog lacks `node`'s type. */
export const withFallback = (node: Node, fallback: Node): Node => ({ ...node, fallback });

let rowBindings = 0;
/**
 * A row template over a list value. The callback runs once, against a reference to the row, so the
 * template is the same for every row.
 */
export const rowTemplate = <R>(
    items: Expr<readonly R[] | undefined, ExprScope, unknown>,
    render: (row: Ref<R, never>) => Node
) => {
    const binding = `~row${++rowBindings}`;
    const source = (items as { [exprIr]: Expression })[exprIr];
    return {
        items,
        as: binding,
        template: render(viewRef<R>(ir.Expression.localReference({ name: binding }))),
        // A list over a data query can page it.
        query: source.kind === "localReference" ? source.value.name : undefined,
    };
};

// Screens.

/** A data query in another ontology, such as `"local"` for durable local state. */
export interface InOntology<Q> {
    readonly "~inOntology": string;
    readonly query: Q;
}
const requiredQueries = new WeakSet<object>();
/**
 * Marks a query for one row as one whose row must exist: when it finds none, the screen's view
 * raises `NotFound` to the nearest boundary that catches it, instead of rendering without it.
 */
export const required = <Q extends AnyTypedQuery | InOntology<AnyTypedQuery>>(query: Q): Q => {
    requiredQueries.add(query);
    return query;
};
export const inOntology = <Q extends AnyTypedQuery>(ontology: string, query: Q): InOntology<Q> => ({
    "~inOntology": ontology,
    query,
});
type DataResult<V> = V extends InOntology<infer Q> ? QueryResult<Q> : QueryResult<V>;

export interface ScreenDefinition<
    O extends OntologyDefinition,
    L extends OntologyDefinition,
    P extends Record<string, InputType<unknown>>,
    S extends Record<string, InputType<unknown>>,
    D extends Record<string, AnyTypedQuery | InOntology<AnyTypedQuery>>,
> {
    readonly title?:
        | Val<string>
        | ((refs: { params: InputRefs<P>; state: InputRefs<S> }) => Val<string | undefined>);
    readonly params?: P;
    readonly state?: S;
    readonly data?: (refs: {
        params: InputRefs<P>;
        state: InputRefs<S>;
        query: QueryBuilder<O>;
        local: QueryBuilder<L>;
    }) => D;
    readonly view: (refs: {
        params: InputRefs<P>;
        state: InputRefs<S>;
        data: { readonly [K in keyof D]: Ref<DataResult<D[K]>, never> };
    }) => Node;
}

/** A component built by `ui.component`. */
export interface Component<O extends OntologyDefinition, N extends string, S> {
    readonly document: ComponentDocument;
    /** The fragment's selection over a parent query's row: spread it into `select`. */
    readonly fields: (row: RowRef<O, N>) => S;
    /** Renders the component for a row that selected `fields`. */
    readonly render: (row: Expr<SelectionResult<S> | undefined, ExprScope, unknown>) => Node;
}

/** A screen definition's compiled document, with its params' types for typed navigation. */
export type Screen<P = unknown> = ScreenDocument & { readonly "~params"?: P };

/**
 * Builders bound to an ontology (`O`) and the app's local ontology (`L`), for typed queries:
 * `const ui = uiBuilder<TrackerOntology, LocalOntology>()`.
 */
export function uiBuilder<O extends OntologyDefinition, L extends OntologyDefinition = never>() {
    const query = queryBuilder<O>();
    const local = queryBuilder<L>();
    const screen = <
        const P extends Record<string, InputType<unknown>> = {},
        const S extends Record<string, InputType<unknown>> = {},
        const D extends Record<string, AnyTypedQuery | InOntology<AnyTypedQuery>> = {},
    >(
        id: string,
        definition: ScreenDefinition<O, L, P, S, D>
    ): Screen<{ [K in keyof P]: P[K] extends InputType<infer T> ? T : never }> => {
        const inputs = (declared: Record<string, InputType<unknown>> | undefined) =>
            Object.fromEntries(
                Object.entries(declared ?? {}).map(([name, type]) => [name, stateRef(name, type.type)])
            ) as never;
        const params = inputs(definition.params) as InputRefs<P>;
        const state = inputs(definition.state) as InputRefs<S>;
        const data = definition.data?.({ params, state, query, local }) ?? ({} as D);

        const queries = Object.fromEntries(
            Object.entries(data).map(([name, value]) => [name, "~inOntology" in value ? value.query : value])
        ) as Record<string, AnyTypedQuery>;
        const compiled = Object.keys(queries).length ? compileQuery(queries).document : { select: [] };
        // Local queries name their ontology on the source; the typed builder knows only one.
        const select = compiled.select.map((selection) => {
            const value = data[selection.kind === "sub" ? selection.value.name : ""];
            if (selection.kind !== "sub" || !value || !("~inOntology" in value)) return selection;
            const query: Query = {
                ...selection.value.query,
                from: {
                    ...selection.value.query.from,
                    source: { ...selection.value.query.from.source, ontology: value["~inOntology"] },
                },
            };
            return { ...selection, value: { ...selection.value, query } };
        });

        const dataRefs = Object.fromEntries(
            Object.keys(data).map((name) => [name, viewRef(ir.Expression.localReference({ name }))])
        ) as never;
        const root = definition.view({ params, state, data: dataRefs });
        const components = new Map<string, ComponentDocument>();
        const view = flatten(root, components);
        const title =
            typeof definition.title === "function" ? definition.title({ params, state }) : definition.title;
        const field = ([name, type]: [string, InputType<unknown>]): FieldDef => ({
            name,
            displayName: name,
            type: type.type,
        });
        const cell = ([name, type]: [string, InputType<unknown>]): StateCell => ({
            name,
            type: type.type,
            ...(type.default ? { default: type.default } : {}),
        });
        return {
            format: UI_FORMAT,
            compatibilityDate: COMPATIBILITY_DATE,
            id,
            ...(title !== undefined ? { title: lowerValue(title)! } : {}),
            params: Object.entries(definition.params ?? {}).map(field),
            state: Object.entries(definition.state ?? {}).map(cell),
            data: { ...(compiled.inputs ? { inputs: compiled.inputs } : {}), select },
            view,
            ...(components.size ? { components: Object.fromEntries(components) } : {}),
            ...(Object.values(data).some((value) => requiredQueries.has(value))
                ? {
                      required: Object.entries(data)
                          .filter(([, value]) => requiredQueries.has(value))
                          .map(([name]) => name),
                  }
                : {}),
        };
    };

    /**
     * A component: a fragment of one object type's data, and the view that renders it. A parent
     * spreads `fields(row)` into its query's selection and renders `render(row)`; the view reads
     * only what the fragment selects.
     *
     * ```ts
     * const issueRow = ui.component("issueRow", {
     *     on: "Issue",
     *     select: (issue) => ({ issueId: issue.issueId, title: issue.title }),
     *     view: (issue) => listItem({ title: issue.title }),
     * });
     * query.from({ issue: "Issue" }).select(({ issue }) => ({ ...issueRow.fields(issue) }));
     * list(data.issues, { key: "issueId" }, (row) => issueRow.render(row));
     * ```
     */
    const component = <
        const N extends keyof O["objectTypes"] & string,
        const S extends Record<string, unknown>,
    >(
        id: string,
        definition: {
            readonly on: N;
            readonly select: (row: RowRef<O, N>, query: QueryBuilder<O>) => S;
            readonly view: (row: Ref<SelectionResult<S>, never>) => Node;
        }
    ): Component<O, N, S> => {
        const binding = `${definition.on.charAt(0).toLowerCase()}${definition.on.slice(1)}`;
        // The fragment's selection, over its own binding, exactly as a parent spreads it.
        const typed = (
            query.from as (sources: Record<string, string>) => {
                select(callback: (refs: Record<string, unknown>) => unknown): { ir: Query };
            }
        )({ [binding]: definition.on }).select((refs) => definition.select(refs[binding] as never, query));
        const fields = Object.keys(
            definition.select(expressionRef(ir.Expression.localReference({ name: binding })) as never, query)
        );
        const nested = new Map<string, ComponentDocument>();
        const view = flatten(
            definition.view(viewRef<SelectionResult<S>>(ir.Expression.localReference({ name: binding }))),
            nested
        );
        const document: ComponentDocument = {
            id,
            on: { objectType: definition.on },
            binding,
            select: typed.ir.select,
            fields,
            view,
        };
        nestedComponents.set(document, [...nested.values()]);
        return {
            document,
            fields: (row) => definition.select(row, query),
            render: (row) => ({ ...element("component", { component: id, row }), component: document }),
        };
    };
    return { screen, component, query, local };
}

/** An app document from its screens. */
export const app = (options: {
    readonly id: string;
    readonly title: string;
    readonly tabs: readonly AppTab[];
    readonly screens: readonly ScreenDocument[];
}): AppDocument => ({
    format: UI_FORMAT,
    compatibilityDate: COMPATIBILITY_DATE,
    id: options.id,
    title: options.title,
    tabs: options.tabs,
    screens: Object.fromEntries(options.screens.map((screen) => [screen.id, screen])),
});

/**
 * Flattens a node tree into ID-keyed elements. IDs are paths unless a node names its own. The
 * components the tree renders are collected into `components`, with the ones they render.
 */
function flatten(root: Node, components: Map<string, ComponentDocument> = new Map()): ScreenDocument["view"] {
    const elements: Record<string, UiElement> = {};
    const add = (node: Node, path: string): string => {
        if (node.component) collectComponent(node.component, components);
        const id = node.id ?? path;
        if (elements[id]) throw new Error(`Two elements have the ID ${JSON.stringify(id)}.`);
        const props: Record<string, UiValue> = {};
        // Reserve the ID before children, so it reads in document order.
        elements[id] = { type: node.type };
        // Nodes become element slots wherever they sit in a prop: a node, a list of them, or a
        // record of them (a boundary's `catch` branches).
        const lowerProp = (value: unknown, path: string): UiValue | undefined => {
            if (isNode(value)) return { $elements: [add(value, path)] };
            if (Array.isArray(value) && value.length && value.every(isNode))
                return { $elements: value.map((child, i) => add(child, `${path}${i}`)) };
            if (
                value !== null &&
                typeof value === "object" &&
                !Array.isArray(value) &&
                Object.getPrototypeOf(value) === Object.prototype &&
                Object.values(value).length > 0 &&
                Object.values(value).every((item) => item === undefined || isNode(item))
            )
                return Object.fromEntries(
                    Object.entries(value)
                        .filter(([, item]) => item !== undefined)
                        .map(([key, item]) => [key, lowerProp(item, `${path}.${key}`)!])
                );
            return lowerValue(value);
        };
        for (const [key, value] of Object.entries(node.props)) {
            const lowered = lowerProp(value, `${id}.${key}`);
            if (lowered !== undefined) props[key] = lowered;
        }
        const children = node.children.map((child, i) => add(child, `${id}.${i}`));
        elements[id] = {
            type: node.type,
            ...(Object.keys(props).length ? { props } : {}),
            ...(children.length ? { children } : {}),
            ...(node.visible ? { visible: node.visible } : {}),
            ...(node.fallback ? { fallback: add(node.fallback, `${id}.fallback`) } : {}),
        };
        return id;
    };
    return { root: add(root, "root"), elements };
}

const nestedComponents = new WeakMap<ComponentDocument, readonly ComponentDocument[]>();
function collectComponent(component: ComponentDocument, into: Map<string, ComponentDocument>) {
    const existing = into.get(component.id);
    if (existing && existing !== component)
        throw new Error(`Two components are named ${JSON.stringify(component.id)}.`);
    into.set(component.id, component);
    for (const nested of nestedComponents.get(component) ?? []) collectComponent(nested, into);
}
