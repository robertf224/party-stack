import type {
    Expression,
    FieldDef,
    QueryDocument,
    QuerySelection,
    TypeDef,
} from "@party-stack/ontology-spec";

/** The format identifier every document carries. Bumped only for incompatible changes. */
export const UI_FORMAT = "party-stack.ui/0";

/**
 * A value in a document. Plain JSON is a literal. An object with a single `$`-prefixed key is
 * one of the tagged forms below; a literal object that needs such a key is written as an
 * expression (`{ $expr: { kind: "literal", value } }`).
 */
export type UiValue =
    | string
    | number
    | boolean
    | null
    | ExpressionValue
    | BindValue
    | CommandsValue
    | ElementsValue
    | readonly UiValue[]
    | { readonly [key: string]: UiValue };

/** A value computed by party-stack's expression IR, in the element's scope. */
export interface ExpressionValue {
    readonly $expr: Expression;
}
/** A two-way binding to a state cell. The host owns the value while it is being edited. */
export interface BindValue {
    readonly $bind: string;
}
/** Commands run in order when the element's event fires. */
export interface CommandsValue {
    readonly $commands: readonly Command[];
}
/** Element IDs rendered in a slot (a list's row template, a sheet's body, a swipe's actions). */
export interface ElementsValue {
    readonly $elements: readonly string[];
}

/**
 * What an event does. Everything is declarative: the host runs navigation, state changes and
 * actions, so documents never carry code.
 */
export type Command =
    | {
          readonly kind: "navigate";
          readonly screen: string;
          readonly params?: Readonly<Record<string, Expression>>;
          /** Object identity for a shared-element transition into the next screen. */
          readonly transition?: { readonly name: string; readonly key: Expression };
      }
    | { readonly kind: "back" }
    | { readonly kind: "setState"; readonly cell: string; readonly value: Expression }
    | {
          readonly kind: "runAction";
          /** Absent for the screen's main ontology; `"local"` for durable local state. */
          readonly ontology?: string;
          readonly action: string;
          readonly parameters: Readonly<Record<string, Expression>>;
          /** Asks before running, with this message. */
          readonly confirm?: string;
      }
    | { readonly kind: "openSheet"; readonly sheet: string }
    | { readonly kind: "closeSheet" }
    | {
          /** Submits the enclosing action form: runs its action with the edited parameters. */
          readonly kind: "submitForm";
      }
    | {
          /** Raises the page limit of a paged data query, so a list can load more rows. */
          readonly kind: "loadMore";
          readonly query: string;
      };

/** One node of the flat, ID-keyed view tree. */
export interface UiElement {
    /** A catalog component type, such as `"stack"` or `"list"`. */
    readonly type: string;
    readonly props?: Readonly<Record<string, UiValue>>;
    readonly children?: readonly string[];
    /** Rendered when the host's catalog has no component for `type`. */
    readonly fallback?: string;
    /** Rendered only when this expression is true. */
    readonly visible?: Expression;
}

/**
 * An ephemeral view-state cell: it lives as long as the screen instance. Durable state is not a
 * cell: it is objects in the local ontology (`source.ontology: "local"`), read with the same
 * queries and written with the same actions as shared data.
 */
export interface StateCell {
    readonly name: string;
    readonly type: TypeDef;
    readonly default?: Expression;
}

export interface ScreenDocument {
    readonly format: typeof UI_FORMAT;
    /** The catalog behaviour the document was written against, as `YYYY-MM-DD`. */
    readonly compatibilityDate: string;
    readonly id: string;
    readonly title?: UiValue;
    /** Values supplied by navigation. Queries and views read them as inputs. */
    readonly params: readonly FieldDef[];
    /** Ephemeral view state. Queries and views read it as inputs too. */
    readonly state: readonly StateCell[];
    /**
     * The screen's demand: one named root query per selection, over the inputs (params and
     * state). The host computes everything the screen reads from this alone.
     */
    readonly data: QueryDocument;
    readonly view: ViewTree;
    /** Roots read for one row that must exist: a missing row raises `NotFound` to the nearest
     * boundary that catches it. A single-row root not listed here may be absent (`undefined`). */
    readonly required?: readonly string[];
    /** The components (fragments) this screen's view renders, by name. */
    readonly components?: Readonly<Record<string, ComponentDocument>>;
}

export interface ViewTree {
    readonly root: string;
    readonly elements: Readonly<Record<string, UiElement>>;
}

/**
 * A component: a fragment of one object type's data and the view that renders it. Its selection
 * is spread into the queries of the screens that use it, so a screen still runs one query per
 * root; a `component` element then renders the view with only the component's own fields
 * (masking). Components can't read screen state, params or other data.
 */
export interface ComponentDocument {
    readonly id: string;
    readonly on: { readonly objectType: string; readonly ontology?: string };
    /** The row binding the selection and the view read. */
    readonly binding: string;
    /** The selection over `binding`, as a parent query spreads it. */
    readonly select: readonly QuerySelection[];
    /** The top-level names the selection produces: what the view may read. */
    readonly fields: readonly string[];
    readonly view: ViewTree;
}

/** A tab in the app shell. */
export interface AppTab {
    readonly screen: string;
    readonly label: string;
    /** An SF Symbol name; hosts without symbols ignore it. */
    readonly icon?: string;
}

/** An app: screens and how the shell presents them. */
export interface AppDocument {
    readonly format: typeof UI_FORMAT;
    readonly compatibilityDate: string;
    readonly id: string;
    readonly title: string;
    readonly tabs: readonly AppTab[];
    readonly screens: Readonly<Record<string, ScreenDocument>>;
}

export const isExpressionValue = (value: unknown): value is ExpressionValue =>
    typeof value === "object" && value !== null && "$expr" in value;
export const isBindValue = (value: unknown): value is BindValue =>
    typeof value === "object" && value !== null && "$bind" in value;
export const isCommandsValue = (value: unknown): value is CommandsValue =>
    typeof value === "object" && value !== null && "$commands" in value;
export const isElementsValue = (value: unknown): value is ElementsValue =>
    typeof value === "object" && value !== null && "$elements" in value;

/** Root queries a screen declares, by name. */
export const screenQueries = (document: ScreenDocument) =>
    document.data.select.flatMap((selection) =>
        selection.kind === "sub"
            ? [
                  {
                      name: selection.value.name,
                      query: selection.value.query,
                      cardinality: selection.value.cardinality,
                  },
              ]
            : []
    );

export interface ValidationIssue {
    readonly path: string;
    readonly message: string;
}

/**
 * Structural checks a host runs before trusting a document: element references resolve, every
 * element is reachable once, names don't collide and commands name things that exist.
 */
export function validateScreen(
    document: ScreenDocument,
    options: { readonly screens?: readonly string[]; readonly actions?: readonly string[] } = {}
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const issue = (path: string, message: string) => issues.push({ path, message });
    if (document.format !== UI_FORMAT) issue("format", `Unknown format ${JSON.stringify(document.format)}.`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(document.compatibilityDate))
        issue("compatibilityDate", "A compatibility date is written YYYY-MM-DD.");
    const inputs = new Set<string>();
    for (const [index, name] of [
        ...document.params.map((p) => p.name),
        ...document.state.map((s) => s.name),
    ].entries()) {
        if (inputs.has(name))
            issue(`inputs.${index}`, `The input ${JSON.stringify(name)} is declared twice.`);
        inputs.add(name);
    }
    for (const selection of document.data.select)
        if (selection.kind !== "sub") issue("data.select", "Screen data selects named root queries only.");
    const checkTree = (tree: ViewTree, prefix: string, state: readonly StateCell[]) => {
        const elements = tree.elements;
        if (!elements[tree.root]) issue(`${prefix}.root`, "The root element is missing.");
        const seen = new Map<string, string>();
        const visit = (id: string, path: string) => {
            const element = elements[id];
            if (!element) return issue(path, `Unknown element ${JSON.stringify(id)}.`);
            if (seen.has(id))
                return issue(path, `Element ${JSON.stringify(id)} is used twice (also at ${seen.get(id)}).`);
            seen.set(id, path);
            if (element.type === "component") {
                const name = element.props?.component;
                if (typeof name !== "string" || !document.components?.[name])
                    issue(`${path}.component`, `Renders unknown component ${JSON.stringify(name)}.`);
            }
            for (const [key, value] of Object.entries(element.props ?? {})) {
                if (isElementsValue(value))
                    value.$elements.forEach((child, i) => visit(child, `${path}.${key}.${i}`));
                // A record of slots (a boundary's `catch` branches).
                else if (value && typeof value === "object" && !Array.isArray(value) && !("$expr" in value))
                    for (const [branch, slot] of Object.entries(value))
                        if (isElementsValue(slot as UiValue))
                            (slot as { $elements: readonly string[] }).$elements.forEach((child, i) =>
                                visit(child, `${path}.${key}.${branch}.${i}`)
                            );
                if (isBindValue(value) && !state.some((cell) => cell.name === value.$bind))
                    issue(`${path}.${key}`, `Binds unknown state ${JSON.stringify(value.$bind)}.`);
                if (isCommandsValue(value))
                    for (const command of value.$commands) {
                        if (
                            command.kind === "navigate" &&
                            options.screens &&
                            !options.screens.includes(command.screen)
                        )
                            issue(
                                `${path}.${key}`,
                                `Navigates to unknown screen ${JSON.stringify(command.screen)}.`
                            );
                        if (
                            command.kind === "runAction" &&
                            !command.ontology &&
                            options.actions &&
                            !options.actions.includes(command.action)
                        )
                            issue(`${path}.${key}`, `Runs unknown action ${JSON.stringify(command.action)}.`);
                        if (command.kind === "setState" && !state.some((cell) => cell.name === command.cell))
                            issue(`${path}.${key}`, `Sets unknown state ${JSON.stringify(command.cell)}.`);
                    }
            }
            const formAction = element.type === "actionForm" ? element.props?.action : undefined;
            if (
                typeof formAction === "string" &&
                !element.props?.ontology &&
                options.actions &&
                !options.actions.includes(formAction)
            )
                issue(`${path}.action`, `Runs unknown action ${JSON.stringify(formAction)}.`);
            element.children?.forEach((child, i) => visit(child, `${path}.children.${i}`));
            if (element.fallback) visit(element.fallback, `${path}.fallback`);
        };
        visit(tree.root, `${prefix}.root`);
        for (const id of Object.keys(elements))
            if (!seen.has(id)) issue(`${prefix}.elements.${id}`, "Unreachable element.");
    };
    checkTree(document.view, "view", document.state);
    // Components see only their own fields: no screen state.
    for (const [name, component] of Object.entries(document.components ?? {}))
        checkTree(component.view, `components.${name}.view`, []);
    return issues;
}
