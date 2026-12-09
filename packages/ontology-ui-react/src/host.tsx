/**
 * The React host: it interprets documents against LiveOntology views and renders them through a
 * component catalog. It imports neither react-dom nor react-native, so web and native catalogs
 * share it.
 */
import {
    ScreenInstance,
    componentLocals,
    evaluate,
    isBindValue,
    queryInputs,
} from "@party-stack/ontology-ui";
import { compileQuery } from "@party-stack/ontology-ui/tanstack";
import { useLiveQuery } from "@tanstack/react-db";
import {
    createContext,
    useCallback,
    useContext,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from "react";
import type { LiveOntology, OntologyDefinition } from "@party-stack/ontology";
import type { Query } from "@party-stack/ontology-spec";
import type {
    AppDocument,
    Command,
    CommandsValue,
    ElementsValue,
    FormDraft,
    ScreenHost,
    ScreenSnapshot,
    UiElement,
} from "@party-stack/ontology-ui";
import type { ComponentType, ReactNode } from "react";

// Catalogs.

/** What a catalog component receives: its props resolved, and ways to render slots and run commands. */
export interface ElementProps {
    readonly id: string;
    readonly element: UiElement;
    /** Resolved props: expressions evaluated, bindings read. Commands and slots pass through. */
    readonly props: Readonly<Record<string, any>>;
    readonly children: ReactNode;
    /** Renders a slot's elements, with extra local bindings (a row). */
    readonly render: (
        slot: ElementsValue | undefined,
        locals?: Readonly<Record<string, unknown>>
    ) => ReactNode;
    /** Runs a prop's commands, with extra local bindings. */
    readonly run: (commands: CommandsValue | undefined, locals?: Readonly<Record<string, unknown>>) => void;
    /** Sets a bound prop's state cell. The host owns the value while it is edited. */
    readonly set: (prop: string, value: unknown) => void;
    /** Evaluates a prop in extra local bindings: a list's key for one row. */
    readonly resolveIn: (prop: string, locals: Readonly<Record<string, unknown>>) => any;
    /** Resolves the props of a slot's first element in extra local bindings: an option for one row. */
    readonly resolveSlot: (
        slot: ElementsValue | undefined,
        locals: Readonly<Record<string, unknown>>
    ) => Record<string, any>;
    readonly locals: Readonly<Record<string, unknown>>;
}

export interface NavEntry {
    readonly key: string;
    readonly screen: string;
    readonly params: Readonly<Record<string, unknown>>;
    readonly transition?: { readonly name: string; readonly key: unknown };
}

export interface ShellProps {
    readonly app: AppDocument;
    readonly tab: string;
    readonly stack: readonly NavEntry[];
    /** Every opened tab's stack, for shells that keep all tabs mounted. */
    readonly stacks: Readonly<Record<string, readonly NavEntry[]>>;
    readonly selectTab: (screen: string) => void;
    /** Pops a tab's stack to `depth` entries: a native back gesture already happened. */
    readonly popTo: (tab: string, depth: number) => void;
    readonly renderScreen: (entry: NavEntry) => ReactNode;
}

export interface ScreenFrameProps {
    readonly title?: string;
    readonly canGoBack: boolean;
    readonly back: () => void;
    readonly loading: boolean;
    readonly running: boolean;
    readonly error?: string;
    readonly dismissError: () => void;
    readonly children: ReactNode;
}

export interface Catalog {
    readonly name: string;
    /** The newest compatibility date whose behaviour this catalog implements. */
    readonly compatibilityDate: string;
    readonly components: Readonly<Record<string, ComponentType<ElementProps>>>;
    readonly Shell: ComponentType<ShellProps>;
    readonly ScreenFrame: ComponentType<ScreenFrameProps>;
    /** Shown for an element type the catalog lacks, when the element has no fallback. */
    readonly Unknown?: ComponentType<{ readonly type: string }>;
    /** Wraps a navigation state change, for view transitions keyed by object identity. */
    readonly transition?: (update: () => void, transition: NavEntry["transition"]) => void;
    readonly confirm?: (message: string) => Promise<boolean>;
}

// Host context.

interface Host {
    readonly app: AppDocument;
    readonly catalog: Catalog;
    readonly ontologies: Readonly<Record<string, LiveOntology<OntologyDefinition>>>;
    readonly now: () => unknown;
    readonly context?: Readonly<Record<string, unknown>>;
    readonly push: (entry: Omit<NavEntry, "key">) => void;
    readonly pop: () => void;
}
const HostContext = createContext<Host | undefined>(undefined);
const useHost = () => {
    const host = useContext(HostContext);
    if (!host) throw new Error("Render documents inside <OntologyUiApp>.");
    return host;
};

interface ScreenContextValue {
    readonly instance: ScreenInstance;
    readonly snapshot: ScreenSnapshot;
    readonly loading: boolean;
}
const ScreenContext = createContext<ScreenContextValue | undefined>(undefined);
/** The current screen's instance and snapshot, for catalog components that page lists or open sheets. */
export const useScreen = () => {
    const screen = useContext(ScreenContext);
    if (!screen) throw new Error("useScreen reads a screen's context.");
    return screen;
};

export interface OntologyUiAppProps {
    readonly app: AppDocument;
    readonly catalog: Catalog;
    /** LiveOntology views by the names documents use; `""` is the main one. */
    readonly ontologies: Readonly<Record<string, LiveOntology<OntologyDefinition>>>;
    readonly now: () => unknown;
    readonly context?: Readonly<Record<string, unknown>>;
    /** The screen to open first, instead of the first tab. */
    readonly initial?: Omit<NavEntry, "key">;
}

let entries = 0;
const entry = (value: Omit<NavEntry, "key">): NavEntry => ({ ...value, key: `${value.screen}:${++entries}` });

/** An app built only from documents: the catalog's shell, with a navigation stack per tab. */
export function OntologyUiApp({ app, catalog, ontologies, now, context, initial }: OntologyUiAppProps) {
    const firstTab = app.tabs[0]?.screen ?? Object.keys(app.screens)[0]!;
    const [navigation, setNavigation] = useState(() => {
        const tab = initial && app.tabs.some((t) => t.screen === initial.screen) ? initial.screen : firstTab;
        const stack = [entry({ screen: tab, params: {} })];
        if (initial && initial.screen !== tab) stack.push(entry(initial));
        // Every tab has a stack from the start: native tab views keep all tabs mounted. Shells
        // that show one tab at a time only mount that tab's screens.
        const stacks: Record<string, readonly NavEntry[]> = Object.fromEntries(
            app.tabs.map((t) => [t.screen, [entry({ screen: t.screen, params: {} })]])
        );
        return { tab, stacks: { ...stacks, [tab]: stack } };
    });
    const change = useCallback(
        (update: (current: typeof navigation) => typeof navigation, transition?: NavEntry["transition"]) => {
            const apply = () => setNavigation(update);
            if (catalog.transition) catalog.transition(apply, transition);
            else apply();
        },
        [catalog]
    );
    const host = useMemo<Host>(
        () => ({
            app,
            catalog,
            ontologies,
            now,
            ...(context ? { context } : {}),
            push: (next) =>
                change(
                    (current) => ({
                        ...current,
                        stacks: {
                            ...current.stacks,
                            [current.tab]: [...(current.stacks[current.tab] ?? []), entry(next)],
                        },
                    }),
                    next.transition
                ),
            pop: () =>
                change((current) => {
                    const stack = current.stacks[current.tab] ?? [];
                    return stack.length > 1
                        ? { ...current, stacks: { ...current.stacks, [current.tab]: stack.slice(0, -1) } }
                        : current;
                }, navigation.stacks[navigation.tab]?.at(-1)?.transition),
        }),
        [app, catalog, ontologies, now, context, change, navigation]
    );
    const selectTab = (screen: string) =>
        change((current) => ({
            tab: screen,
            stacks: current.stacks[screen]
                ? current.stacks
                : { ...current.stacks, [screen]: [entry({ screen, params: {} })] },
        }));
    const Shell = catalog.Shell;
    return (
        <HostContext.Provider value={host}>
            <Shell
                app={app}
                tab={navigation.tab}
                stack={navigation.stacks[navigation.tab] ?? []}
                stacks={navigation.stacks}
                selectTab={selectTab}
                popTo={(tab, depth) =>
                    setNavigation((current) => ({
                        ...current,
                        stacks: {
                            ...current.stacks,
                            [tab]: (current.stacks[tab] ?? []).slice(0, Math.max(1, depth)),
                        },
                    }))
                }
                renderScreen={(screen) => <ScreenView key={screen.key} entry={screen} />}
            />
        </HostContext.Provider>
    );
}

// Screens.

/** One data query, live. The number of queries is fixed per document, so hook order is stable. */
function useDataQuery(
    host: Host,
    root: { name: string; query: Query; cardinality: "one" | "many" },
    inputs: Readonly<Record<string, unknown>>
) {
    const ontologyName = root.query.from.source.ontology ?? "";
    const ontology = host.ontologies[ontologyName];
    if (!ontology) throw new Error(`No ontology named ${JSON.stringify(ontologyName)} is open.`);
    // Compile once per query and input values: TanStack DB otherwise re-derives the query's
    // identity from its IR on every render, which is slow on Hermes.
    const used = queryInputs(root.query);
    const values = used.map((name) => inputs[name]);
    const key = JSON.stringify([ontologyName, root.name, root.query, values]);
    const query = useMemo(
        () =>
            compileQuery(
                root.query,
                {
                    ontologies: Object.fromEntries(
                        Object.entries(host.ontologies).map(([name, view]) => [name, view.ir])
                    ),
                    collection: (name, objectType) => {
                        const collection = host.ontologies[name]?.objects[objectType];
                        if (!collection) throw new Error(`No collection for ${objectType}.`);
                        return collection;
                    },
                    inputs,
                    ...(host.context ? { context: host.context } : {}),
                    now: host.now,
                },
                { cardinality: root.cardinality }
            ),
        // oxlint-disable-next-line react-hooks/exhaustive-deps -- `key` covers the query and its inputs.
        [key, host]
    );
    const result = useLiveQuery({ query, queryKey: [key], client: ontology.dbClient } as never) as {
        data: unknown;
        isLoading: boolean;
    };
    return result;
}

export function ScreenView({ entry: screen }: { readonly entry: NavEntry }) {
    const host = useHost();
    const document = host.app.screens[screen.screen];
    if (!document) throw new Error(`Unknown screen ${JSON.stringify(screen.screen)}.`);
    const hostRef = useRef(host);
    hostRef.current = host;
    const [instance] = useState(() => {
        const screenHost: ScreenHost = {
            navigate: (name, params, transition) =>
                hostRef.current.push({ screen: name, params, ...(transition ? { transition } : {}) }),
            back: () => hostRef.current.pop(),
            runAction: async (ontologyName, action, parameters) => {
                const ontology = hostRef.current.ontologies[ontologyName ?? ""];
                const run = ontology?.actions[action] as
                    | ((p: Record<string, unknown>) => Promise<unknown>)
                    | undefined;
                if (!run) throw new Error(`Unknown action ${JSON.stringify(action)}.`);
                await run(parameters);
            },
            ...(host.catalog.confirm ? { confirm: host.catalog.confirm } : {}),
            now: host.now,
            ...(host.context ? { context: host.context } : {}),
        };
        return new ScreenInstance(document, screen.params, screenHost);
    });
    const snapshot = useSyncExternalStore(instance.subscribe, instance.getSnapshot, instance.getSnapshot);
    const inputs = instance.inputs(snapshot);
    const data: Record<string, unknown> = {};
    let loading = false;
    for (const root of instance.queries(snapshot)) {
        // oxlint-disable-next-line react-hooks/rules-of-hooks -- a document's queries are fixed.
        const result = useDataQuery(host, root, inputs);
        data[root.name] = result.data;
        loading ||= result.isLoading;
    }
    const title = document.title === undefined ? undefined : instance.resolve(document.title, data);
    const Frame = host.catalog.ScreenFrame;
    const stack = useContext(StackDepthContext);
    return (
        <ScreenContext.Provider value={{ instance, snapshot, loading }}>
            <Frame
                {...(typeof title === "string" ? { title } : {})}
                canGoBack={stack > 0}
                back={host.pop}
                loading={loading}
                running={snapshot.running > 0}
                {...(snapshot.error ? { error: snapshot.error } : {})}
                dismissError={() => instance.clearError()}
            >
                <FillContext.Provider value={true}>
                    <ElementView id={document.view.root} locals={data} />
                </FillContext.Provider>
            </Frame>
        </ScreenContext.Provider>
    );
}
/**
 * Whether a layout element fills its parent's height. A screen's root does, so a list in it can
 * scroll; elements nested below it size to their content. Catalogs without CSS read it.
 */
export const FillContext = createContext(false);
/** How deep a screen sits in its tab's stack; shells provide it. */
export const StackDepthContext = createContext(0);

// Elements.

const FormContext = createContext<
    | {
          readonly draft: FormDraft;
          readonly setValue: (parameter: string, value: unknown) => void;
      }
    | undefined
>(undefined);

/** The element tree being rendered: the screen's, or a component's. */
const ElementsContext = createContext<Readonly<Record<string, UiElement>> | undefined>(undefined);

/** Renders one element of the current screen. */
export function ElementView({
    id,
    locals,
}: {
    readonly id: string;
    readonly locals: Readonly<Record<string, unknown>>;
}) {
    const host = useHost();
    const { instance } = useScreen();
    const form = useContext(FormContext);
    const elements = useContext(ElementsContext) ?? instance.document.view.elements;
    const element = elements[id];
    if (!element) return null;
    if (element.visible && evaluate(element.visible, instance.scope(locals)) !== true) return null;
    if (element.type === "component") {
        // A component renders its own tree, reading only its fragment's fields: masking.
        const name = element.props?.component;
        const component = typeof name === "string" ? instance.document.components?.[name] : undefined;
        if (!component) return null;
        const row = instance.resolve(element.props?.row, locals) as Record<string, unknown> | undefined;
        if (!row) return null;
        return (
            <ElementsContext.Provider value={component.view.elements}>
                <ElementView id={component.view.root} locals={componentLocals(component, row)} />
            </ElementsContext.Provider>
        );
    }
    const Component = host.catalog.components[element.type];
    if (!Component) {
        if (element.fallback) return <ElementView id={element.fallback} locals={locals} />;
        const Unknown = host.catalog.Unknown;
        return Unknown ? <Unknown type={element.type} /> : null;
    }
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(element.props ?? {}))
        props[key] = instance.resolve(value, locals);
    const render = (slot: ElementsValue | undefined, extra?: Readonly<Record<string, unknown>>) =>
        slot?.$elements.map((child) => (
            <ElementView key={child} id={child} locals={extra ? { ...locals, ...extra } : locals} />
        ));
    const run = (commands: CommandsValue | undefined, extra?: Readonly<Record<string, unknown>>) => {
        if (!commands) return;
        void instance.run(
            commands.$commands as readonly Command[],
            extra ? { ...locals, ...extra } : locals,
            form?.draft
        );
    };
    const set = (prop: string, value: unknown) => {
        const bound = element.props?.[prop];
        if (isBindValue(bound)) instance.setCell(bound.$bind, value);
    };
    const resolveIn = (prop: string, extra: Readonly<Record<string, unknown>>) =>
        instance.resolve(element.props?.[prop], { ...locals, ...extra });
    const resolveSlot = (slot: ElementsValue | undefined, extra: Readonly<Record<string, unknown>>) => {
        const target = slot?.$elements[0] ? elements[slot.$elements[0]] : undefined;
        return Object.fromEntries(
            Object.entries(target?.props ?? {}).map(([key, value]) => [
                key,
                instance.resolve(value, { ...locals, ...extra }),
            ])
        ) as Record<string, any>;
    };
    return (
        <Component
            id={id}
            element={element}
            props={props}
            render={render}
            run={run}
            set={set}
            resolveIn={resolveIn}
            resolveSlot={resolveSlot}
            locals={locals}
        >
            {element.children?.map((child) => (
                <ElementView key={child} id={child} locals={locals} />
            ))}
        </Component>
    );
}

/**
 * The state of an action form: catalogs render `actionForm` with it, and its fields with
 * `useFormField`. The host owns the draft; the action runs only on submit.
 */
export function ActionFormProvider({
    props,
    children,
}: {
    readonly props: Readonly<Record<string, any>>;
    readonly children: ReactNode;
}) {
    const [values, setValues] = useState<Record<string, unknown>>({});
    const after = (props.after as CommandsValue | undefined)?.$commands ?? [];
    const draft: FormDraft = {
        action: props.action as string,
        ...(props.ontology ? { ontology: props.ontology as string } : {}),
        fixed: (props.fixed as Record<string, unknown> | undefined) ?? {},
        values,
        after,
    };
    return (
        <FormContext.Provider
            value={{
                draft,
                setValue: (parameter, value) => setValues((current) => ({ ...current, [parameter]: value })),
            }}
        >
            {children}
        </FormContext.Provider>
    );
}
/** Submits the enclosing action form: runs its action with the draft, then its `after` commands. */
export function useFormSubmit(locals: Readonly<Record<string, unknown>>): () => Promise<void> {
    const form = useContext(FormContext);
    const { instance } = useScreen();
    if (!form) throw new Error("useFormSubmit reads an action form.");
    return () => instance.run([{ kind: "submitForm" }], locals, form.draft);
}
/** A form field's draft value: what the user typed, else its initial value. */
export function useFormField(parameter: string, initial?: unknown): [unknown, (value: unknown) => void] {
    const form = useContext(FormContext);
    if (!form) throw new Error("Form fields render inside an action form.");
    const value = parameter in form.draft.values ? form.draft.values[parameter] : initial;
    return [value, (next) => form.setValue(parameter, next)];
}
/** Seeds a field's initial value into the draft once, so submitting without editing sends it. */
export function useSeedFormField(parameter: string, initial: unknown) {
    const form = useContext(FormContext);
    const seeded = useRef(false);
    if (form && !seeded.current && initial !== undefined && !(parameter in form.draft.values)) {
        seeded.current = true;
        queueMicrotask(() => form.setValue(parameter, initial));
    }
}
