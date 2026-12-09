/**
 * The standard catalog's vocabulary: typed helpers that build its elements. A host renders each
 * type with its own native component; the document only names the type and its props.
 */
import { element, rowTemplate } from "./builder.js";
import type { Node, Val } from "./builder.js";
import type { Command } from "./document.js";
import type { Expr, ExprScope, Ref } from "@party-stack/ontology-spec/query";

export type Tone = "neutral" | "accent" | "success" | "warning" | "danger";
type Commands = Command | readonly Command[];
type Children = readonly (Node | false | null | undefined)[];
type Items<R> = Expr<readonly R[] | undefined, ExprScope, unknown>;
/** Identity for a shared-element transition: the same name and key on two screens animate. */
export interface Transition {
    readonly name: string;
    readonly key: Val<unknown>;
}

/**
 * Element types and the compatibility date each appeared in. A host whose catalog is older than a
 * document's date renders an element's fallback, or skips it.
 */
export const standardCatalog = {
    stack: "2026-12-01",
    grid: "2026-12-01",
    scroll: "2026-12-01",
    section: "2026-12-01",
    card: "2026-12-01",
    text: "2026-12-01",
    badge: "2026-12-01",
    avatar: "2026-12-01",
    stat: "2026-12-01",
    progress: "2026-12-01",
    barChart: "2026-12-01",
    bar: "2026-12-01",
    list: "2026-12-01",
    listItem: "2026-12-01",
    swipeAction: "2026-12-01",
    button: "2026-12-01",
    textInput: "2026-12-01",
    segmented: "2026-12-01",
    toggle: "2026-12-01",
    sheet: "2026-12-01",
    actionForm: "2026-12-01",
    textField: "2026-12-01",
    choiceField: "2026-12-01",
    option: "2026-12-01",
    hero: "2026-12-01",
    island: "2026-12-01",
    empty: "2026-12-01",
    boundary: "2026-12-09",
} as const;
export type StandardElementType = keyof typeof standardCatalog;

// Layout.

export const stack = (
    children: Children,
    props: {
        readonly direction?: "vertical" | "horizontal";
        readonly gap?: number;
        readonly padding?: number;
        readonly align?: "start" | "center" | "end" | "stretch";
        readonly justify?: "start" | "center" | "end" | "between";
        readonly wrap?: boolean;
    } = {}
) => element("stack", props, children);
export const row = (children: Children, props: Omit<Parameters<typeof stack>[1] & {}, "direction"> = {}) =>
    stack(children, { ...props, direction: "horizontal" });
/** Columns that reflow: as many `minColumnWidth` columns as fit, up to `columns`. */
export const grid = (
    children: Children,
    props: { readonly columns?: number; readonly minColumnWidth?: number; readonly gap?: number } = {}
) => element("grid", props, children);
export const scroll = (
    children: Children,
    props: { readonly padding?: number; readonly gap?: number } = {}
) => element("scroll", props, children);
export const section = (title: Val<string>, children: Children, props: { readonly trailing?: Node } = {}) =>
    element("section", { title, ...props }, children);
export const card = (
    children: Children,
    props: { readonly press?: Commands; readonly padding?: number; readonly transition?: Transition } = {}
) => element("card", props, children);

// Display.

export const text = (
    value: Val<string | number | undefined>,
    props: {
        readonly variant?: "largeTitle" | "title" | "headline" | "body" | "caption" | "mono";
        readonly tone?: Val<Tone>;
        readonly lines?: number;
        /** Formatting the host applies, in its locale: dates are ISO strings. */
        readonly format?: "date" | "datetime";
    } = {}
) => element("text", { value, ...props });
export const badge = (
    label: Val<string | undefined>,
    props: { readonly tone?: Val<Tone | undefined> } = {}
) => element("badge", { label, ...props });
export const avatar = (
    name: Val<string | undefined>,
    props: { readonly color?: Val<string | undefined>; readonly size?: "small" | "medium" | "large" } = {}
) => element("avatar", { name, ...props });
export const stat = (
    label: Val<string>,
    value: Val<number | string | undefined>,
    props: {
        readonly tone?: Val<Tone>;
        readonly caption?: Val<string | undefined>;
        readonly press?: Commands;
    } = {}
) => element("stat", { label, value, ...props });
/** A 0–1 fraction. */
export const progress = (
    value: Val<number | undefined>,
    props: { readonly label?: Val<string>; readonly tone?: Val<Tone> } = {}
) => element("progress", { value, ...props });
/** Horizontal bars, one per row: grouped aggregates read naturally this way. */
export const barChart = <R>(
    items: Items<R>,
    render: (row: Ref<R, never>) => {
        readonly label: Val<string | undefined>;
        readonly value: Val<number | undefined>;
        readonly tone?: Val<Tone | undefined>;
        readonly press?: Commands;
    }
) => {
    const template = rowTemplate(items, (row) => element("bar", render(row)));
    return element("barChart", { items: template.items, as: template.as, bar: template.template });
};
export const empty = (title: Val<string>, props: { readonly message?: Val<string> } = {}) =>
    element("empty", { title, ...props });

// Loading and failure.

/**
 * What a read can fail with, as a boundary catches it: the kind of the backend's failure, or
 * `NotFound` when a query for one row finds none.
 */
export type ReadFailure = "NotFound" | "Unauthenticated" | "Forbidden" | "Unavailable" | "RateLimited";
/** Every kind a boundary can name: a read's failures, plus `default` for anything else. */
export type BoundaryCatch = Partial<Record<ReadFailure | "default", Node>>;

/**
 * Like Suspense and an error boundary together. While a query its subtree reads is loading, it
 * shows `loading`; when one fails, the `catch` branch for the failure's kind (or `default`),
 * with `error` (`{ kind, message }`) in scope. A failure it doesn't catch, or a load with no
 * `loading`, goes to the enclosing boundary; the screen itself is the outermost one. A query
 * that keeps showing earlier results while new inputs load (a search) isn't loading.
 * `analyzeBoundaries` says which queries each boundary waits on and what reaches the screen.
 */
export const boundary = (
    children: Children,
    props: { readonly loading?: Node; readonly catch?: BoundaryCatch } = {}
) => element("boundary", props, children);

// Lists.

/**
 * A virtualized list bound to a data query. When the query has a page limit, scrolling near the
 * end raises it by `pageSize`, so the host keeps only a window of the result live.
 */
export const list = <R>(
    items: Items<R>,
    props: {
        /** The row property that identifies it, for reconciliation and transitions. */
        readonly key: keyof R & string;
        readonly pageSize?: number;
        /** Estimated row height in points, for virtualization. */
        readonly rowHeight?: number;
        readonly empty?: Node;
        readonly header?: Node;
    },
    render: (row: Ref<R, never>) => Node
) => {
    const template = rowTemplate(items, render);
    return element("list", {
        items: template.items,
        as: template.as,
        row: template.template,
        key: props.key,
        ...(template.query ? { query: template.query } : {}),
        ...(props.pageSize ? { pageSize: props.pageSize } : {}),
        ...(props.rowHeight ? { rowHeight: props.rowHeight } : {}),
        ...(props.empty ? { empty: props.empty } : {}),
        ...(props.header ? { header: props.header } : {}),
    });
};
export const listItem = (props: {
    readonly title: Val<string | undefined>;
    readonly subtitle?: Val<string | undefined>;
    readonly leading?: Node;
    readonly trailing?: Node;
    readonly press?: Commands;
    readonly swipe?: { readonly leading?: readonly Node[]; readonly trailing?: readonly Node[] };
    readonly transition?: Transition;
}) => {
    const { swipe, ...rest } = props;
    return element("listItem", {
        ...rest,
        ...(swipe?.leading ? { swipeLeading: swipe.leading } : {}),
        ...(swipe?.trailing ? { swipeTrailing: swipe.trailing } : {}),
    });
};
export const swipeAction = (label: Val<string>, press: Commands, props: { readonly tone?: Val<Tone> } = {}) =>
    element("swipeAction", { label, press, ...props });

// Actions and inputs.

export const button = (
    label: Val<string>,
    press: Commands,
    props: {
        readonly tone?: Val<Tone>;
        readonly variant?: "primary" | "secondary" | "plain";
        readonly disabled?: Val<boolean>;
    } = {}
) => element("button", { label, press, ...props });
/** Text the host edits; `commit` says when the bound state changes: as typing pauses, or on submit. */
export const textInput = (props: {
    readonly bind: Val<string | undefined>;
    readonly placeholder?: Val<string>;
    readonly commit?: "pause" | "submit";
}) => element("textInput", props);
export const segmented = <V extends string>(props: {
    readonly bind: Val<V>;
    readonly options: readonly { readonly value: V; readonly label: string }[];
}) => element("segmented", props);
export const toggle = (props: { readonly bind: Val<boolean>; readonly label: Val<string> }) =>
    element("toggle", props);

// Navigation.

/** A sheet over the screen. Open it with `openSheet(id)`. */
export const sheet = (id: string, props: { readonly title: Val<string> }, children: Children) =>
    element("sheet", props, children, { id });
/** A detail screen's header: the target of a transition from a list row. */
export const hero = (props: {
    readonly title: Val<string | undefined>;
    readonly subtitle?: Val<string | undefined>;
    readonly leading?: Node;
    readonly trailing?: Node;
    readonly transition?: Transition;
}) => element("hero", props);

// Forms: an action's parameters, edited by the host.

/**
 * A form for an action. Its fields edit parameters; `parameters` fixes the rest (such as the
 * object the action targets). Submitting runs the action, then `after`.
 */
export const actionForm = (
    props: {
        readonly action: string;
        readonly ontology?: string;
        readonly parameters?: Readonly<Record<string, unknown>>;
        readonly submitLabel: Val<string>;
        readonly after?: Commands;
    },
    fields: Children
) => {
    const { parameters, ...rest } = props;
    return element("actionForm", { ...rest, ...(parameters ? { fixed: parameters } : {}) }, fields);
};
export const textField = (
    parameter: string,
    props: {
        readonly label: Val<string>;
        readonly placeholder?: Val<string>;
        readonly multiline?: boolean;
        readonly initial?: Val<string | undefined>;
    }
) => element("textField", { parameter, ...props });
export const choiceField = <R>(
    parameter: string,
    props: {
        readonly label: Val<string>;
        readonly initial?: Val<string | undefined>;
    } & (
        | { readonly options: readonly { readonly value: string; readonly label: string }[] }
        | {
              readonly from: Items<R>;
              readonly option: (row: Ref<R, never>) => {
                  readonly value: Val<string>;
                  readonly label: Val<string | undefined>;
              };
          }
    )
) => {
    if ("from" in props) {
        const { from, option, ...rest } = props;
        const template = rowTemplate(from, (row) => element("option", option(row)));
        return element("choiceField", {
            parameter,
            ...rest,
            items: template.items,
            as: template.as,
            option: template.template,
        });
    }
    return element("choiceField", { parameter, ...props });
};

// Escape hatch.

/**
 * An embedded web app, sandboxed, that gets the same LiveOntology contract over a MessagePort as
 * any iframe app. Prototype: hosts render a placeholder.
 */
export const island = (props: {
    readonly src: string;
    readonly title: Val<string>;
    readonly height?: number;
    readonly inputs?: Readonly<Record<string, unknown>>;
}) => element("island", props);
