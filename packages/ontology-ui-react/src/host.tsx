/**
 * The React host: it interprets documents against LiveOntology views and renders them through a
 * component catalog. It imports neither react-dom nor react-native, so web and native catalogs
 * share it.
 */
import { useLiveQueryState } from "@party-stack/ontology-react";
import {
    ScreenInstance,
    analyzeBoundaries,
    componentLocals,
    evaluate,
    isBindValue,
} from "@party-stack/ontology-ui";
import {
    Component as ReactComponent,
    Suspense,
    createContext,
    use,
    useCallback,
    useContext,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from "react";
import type { OntologyDefinition } from "@party-stack/ontology";
import type { LiveOntology } from "@party-stack/ontology";
import type {
    AppDocument,
    ScreenBoundaries,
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
    /** Starts loading what a prop's commands would open; catalogs call it when a press begins. */
    readonly preload: (
        commands: CommandsValue | undefined,
        locals?: Readonly<Record<string, unknown>>
    ) => void;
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
    /** Shown while a screen's data first loads: the screen is its outermost boundary. */
    readonly Loading?: ComponentType;
    /** Shown for a read failure no boundary in the document catches. */
    readonly ErrorView?: ComponentType<{ readonly error: ReadError }>;
}

/** A read failure, as boundaries catch it and `error` reads in their branches. */
export interface ReadError {
    readonly kind: string;
    readonly message: string;
}
const readError = (cause: unknown): ReadError =>
    cause && typeof cause === "object" && "kind" in cause && typeof cause.kind === "string"
        ? { kind: cause.kind, message: String((cause as { message?: unknown }).message ?? cause.kind) }
        : { kind: "Internal", message: cause instanceof Error ? cause.message : String(cause) };

// Host context.

interface Host {
    readonly app: AppDocument;
    readonly catalog: Catalog;
    readonly ontologies: Readonly<Record<string, LiveOntology<OntologyDefinition>>>;
    readonly now: () => unknown;
    readonly context?: Readonly<Record<string, unknown>>;
    readonly push: (entry: Omit<NavEntry, "key">) => void;
    readonly pop: () => void;
    /** Starts a screen's live queries before it opens; they stay for their retention. */
    readonly preload: (screen: string, params: Record<string, unknown>) => void;
}
/** Opens a screen's live queries without rendering it, as `ScreenView` will ask for them. */
const preloadScreen = (
    host: Pick<Host, "app" | "ontologies" | "now" | "context">,
    screen: string,
    params: Record<string, unknown>
) => {
    const document = host.app.screens[screen];
    if (!document) return;
    const instance = new ScreenInstance(document, params, {
        navigate: () => {},
        back: () => {},
        runAction: () => Promise.resolve(),
        now: host.now,
        ...(host.context ? { context: host.context } : {}),
    });
    const inputs = instance.inputs();
    for (const { ontology, document: queries } of instance.documents())
        host.ontologies[ontology]?.liveQuery(queries, { inputs });
};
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
    readonly analysis: ScreenBoundaries;
    /** Changes when a root's state does, so a boundary that failed tries again. */
    readonly resetKey: string;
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
    /** Views by the names documents use; `""` is the main one: typically child views of a
     * worker's replica, which sync the rows a screen reads and evaluate it locally. */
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
            preload: (screen, params) =>
                preloadScreen({ app, ontologies, now, ...(context ? { context } : {}) }, screen, params),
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

/**
 * A screen's queries on one ontology, live. A document reads a fixed set of ontologies, so hook
 * order is stable. While new inputs load, the previous results stay.
 */
/** A root query's state, as boundaries read it. */
type RootState =
    | { readonly status: "loading"; readonly ready: Promise<unknown> }
    | { readonly status: "ready"; readonly value: unknown }
    | { readonly status: "error"; readonly error: unknown };
const RootsContext = createContext<ReadonlyMap<string, RootState>>(new Map());
/** Roots read for one row: a missing row is `NotFound`. */
const SingleRootsContext = createContext<ReadonlySet<string>>(new Set());

/**
 * Renders its children once the roots they read have data. While one is loading it suspends (the
 * nearest boundary with a loading view shows it); when one failed, or a row read for one isn't
 * there, it throws to the nearest boundary that catches that kind.
 */
/** An already-settled thenable: `use` reads it without suspending, so a gate calls `use` once per
 * root on every render, whether or not that root is still loading. */
const SETTLED: Promise<unknown> = Object.assign(Promise.resolve(undefined), {
    status: "fulfilled",
    value: undefined,
});
function Gate({ roots, children }: { readonly roots: readonly string[]; readonly children: ReactNode }) {
    const states = useContext(RootsContext);
    const single = useContext(SingleRootsContext);
    for (const root of roots) {
        const state = states.get(root);
        use(state?.status === "loading" ? state.ready : SETTLED);
        if (!state) continue;
        if (state.status === "error") throw readError(state.error);
        if (state.status === "ready" && single.has(root) && state.value == null)
            throw { kind: "NotFound", message: "It isn't there anymore." } satisfies ReadError;
    }
    return <>{children}</>;
}

interface BoundaryProps {
    readonly element: UiElement;
    readonly roots: readonly string[];
    readonly resetKey: string;
    readonly renderSlot: (slot: unknown, extra?: Readonly<Record<string, unknown>>) => ReactNode;
    /** What the screen shows for a failure that reaches it. */
    readonly fallback?: (error: ReadError) => ReactNode;
    readonly children: ReactNode;
}
interface BoundaryState {
    readonly error?: ReadError;
    readonly resetKey: string;
}
/**
 * A boundary element: Suspense when it has a loading branch, and an error boundary for the kinds
 * its `catch` names (or `default`). A failure it doesn't catch goes on to the enclosing boundary.
 * When its roots' states change, it tries its children again.
 */
class BoundaryView extends ReactComponent<BoundaryProps, BoundaryState> {
    override state: BoundaryState = { resetKey: this.props.resetKey };
    static getDerivedStateFromError(error: unknown): Partial<BoundaryState> {
        return { error: readError(error) };
    }
    static getDerivedStateFromProps(
        props: BoundaryProps,
        state: BoundaryState
    ): Partial<BoundaryState> | null {
        return props.resetKey === state.resetKey ? null : { error: undefined, resetKey: props.resetKey };
    }
    override render() {
        const { element, roots, renderSlot, fallback, children } = this.props;
        const branches = (element.props?.catch ?? {}) as Record<string, unknown>;
        if (this.state.error) {
            const branch = branches[this.state.error.kind] ?? branches.default;
            if (branch) return renderSlot(branch, { error: this.state.error });
            if (fallback) return fallback(this.state.error);
            throw this.state.error;
        }
        const content = <Gate roots={roots}>{children}</Gate>;
        const loading = element.props?.loading;
        return loading ? <Suspense fallback={renderSlot(loading)}>{content}</Suspense> : content;
    }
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
            preload: (name, params) => hostRef.current.preload(name, params),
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
    // The screen's root queries as one document per ontology they read.
    const documents = useMemo(() => instance.documents(snapshot), [instance, snapshot]);
    const data: Record<string, unknown> = {};
    const roots = new Map<string, RootState>();
    let loading = false;
    for (const { ontology: name, document: queries } of documents) {
        const ontology = host.ontologies[name];
        if (!ontology) throw new Error(`No ontology named ${JSON.stringify(name)} is open.`);
        const handle = ontology.liveQuery(queries, { inputs });
        // oxlint-disable-next-line react-hooks/rules-of-hooks -- a document's ontologies are fixed.
        const state = useLiveQueryState(handle);
        for (const selection of queries.select) {
            if (selection.kind !== "sub") continue;
            const root = selection.value.name;
            // A partial document's complete roots render now; its pending ones wait.
            if (state.status === "ready" || (state.status === "partial" && !state.pending.includes(root))) {
                data[root] = state.data[root];
                roots.set(root, { status: "ready", value: state.data[root] });
            } else if (state.status === "error") roots.set(root, { status: "error", error: state.error });
            else roots.set(root, { status: "loading", ready: handle.ready });
        }
        if (state.status === "loading" || state.status === "partial") loading = true;
    }
    const analysis = useMemo(() => analyzeBoundaries(document), [document]);
    // Only a required root's missing row is NotFound.
    const single = useMemo(() => new Set(document.required ?? []), [document]);
    // The screen is the outermost boundary: it waits on what it reads outside boundaries.
    const screenRoots =
        document.view.elements[document.view.root]?.type === "boundary"
            ? []
            : (analysis.boundaries.find((boundary) => boundary.element === document.view.root)?.roots ?? []);
    const resetKey = [...roots].map(([root, state]) => `${root}:${state.status}`).join(",");
    const { Loading, ErrorView } = host.catalog;
    const title = document.title === undefined ? undefined : instance.resolve(document.title, data);
    const Frame = host.catalog.ScreenFrame;
    const stack = useContext(StackDepthContext);
    return (
        <ScreenContext.Provider value={{ instance, snapshot, loading, analysis, resetKey }}>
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
                    <RootsContext value={roots}>
                        <SingleRootsContext value={single}>
                            <BoundaryView
                                element={{ type: "boundary" }}
                                roots={[]}
                                resetKey={resetKey}
                                renderSlot={() => null}
                                fallback={(error) =>
                                    ErrorView ? <ErrorView error={error} /> : <>{error.message}</>
                                }
                            >
                                <Suspense fallback={Loading ? <Loading /> : null}>
                                    <Gate roots={screenRoots}>
                                        <ElementView id={document.view.root} locals={data} />
                                    </Gate>
                                </Suspense>
                            </BoundaryView>
                        </SingleRootsContext>
                    </RootsContext>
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
    const { instance, analysis, resetKey } = useScreen();
    const form = useContext(FormContext);
    const elements = useContext(ElementsContext) ?? instance.document.view.elements;
    const element = elements[id];
    if (!element) return null;
    if (element.visible && evaluate(element.visible, instance.scope(locals)) !== true) return null;
    if (element.type === "boundary") {
        const boundary = analysis.boundaries.find((entry) => entry.element === id);
        const renderSlot = (slot: unknown, extra?: Readonly<Record<string, unknown>>) =>
            ((slot as ElementsValue | undefined)?.$elements ?? []).map((child) => (
                <ElementView key={child} id={child} locals={extra ? { ...locals, ...extra } : locals} />
            ));
        return (
            <BoundaryView
                element={element}
                roots={boundary?.roots ?? []}
                resetKey={resetKey}
                renderSlot={renderSlot}
            >
                {element.children?.map((child) => (
                    <ElementView key={child} id={child} locals={locals} />
                ))}
            </BoundaryView>
        );
    }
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
    const preload = (commands: CommandsValue | undefined, extra?: Readonly<Record<string, unknown>>) => {
        if (commands)
            instance.preload(
                commands.$commands as readonly Command[],
                extra ? { ...locals, ...extra } : locals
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
            preload={preload}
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
