/**
 * The React DOM catalog: the standard elements as web components, a sidebar shell, and view
 * transitions keyed by object identity.
 */
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
    ActionFormProvider,
    StackDepthContext,
    useFormField,
    useFormSubmit,
    useScreen,
    useSeedFormField,
} from "../host.js";
import { avatarColor, choiceOptions, formatValue, initials, numberText, transitionName } from "../shared.js";
import { css } from "./styles.js";
import type { Catalog, ElementProps, ScreenFrameProps, ShellProps } from "../host.js";
import type { CommandsValue, ElementsValue } from "@party-stack/ontology-ui";
import type { CSSProperties, ReactNode } from "react";

const tone = (value: unknown) => (typeof value === "string" ? `ou-tone-${value}` : "");
const transitionStyle = (transition: unknown): CSSProperties | undefined => {
    const name = transitionName(transition);
    return name ? ({ viewTransitionName: name } as CSSProperties) : undefined;
};
const onKey = (action: () => void) => (event: React.KeyboardEvent) => {
    if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        action();
    }
};
/** Lists inside a scroll render inline; a list on its own scrolls and virtualizes. */
const InScrollContext = createContext(false);

function Shell({ app, tab, stack, selectTab, renderScreen }: ShellProps) {
    return (
        <div className="ou-app">
            <style>{css}</style>
            <nav className="ou-nav" aria-label="Sections">
                <h1>{app.title}</h1>
                {app.tabs.map((t) => (
                    <button
                        key={t.screen}
                        type="button"
                        aria-current={t.screen === tab ? "page" : undefined}
                        onClick={() => selectTab(t.screen)}
                    >
                        {t.label}
                    </button>
                ))}
            </nav>
            <main className="ou-main">
                {stack.map((entry, depth) => (
                    <section key={entry.key} className="ou-screen" hidden={depth !== stack.length - 1}>
                        <StackDepthContext.Provider value={depth}>
                            {renderScreen(entry)}
                        </StackDepthContext.Provider>
                    </section>
                ))}
            </main>
        </div>
    );
}

function ScreenFrame({
    title,
    canGoBack,
    back,
    loading,
    running,
    error,
    dismissError,
    children,
}: ScreenFrameProps) {
    return (
        <>
            <header className="ou-header">
                {canGoBack ? (
                    <button type="button" className="ou-back" aria-label="Back" onClick={back}>
                        ‹
                    </button>
                ) : null}
                <h2>{title}</h2>
                {loading || running ? (
                    <span className="ou-loading">{running ? "Saving…" : "Loading…"}</span>
                ) : null}
            </header>
            {error ? (
                <div className="ou-error" role="alert">
                    <span>{error}</span>
                    <button type="button" className="ou-button ou-plain ou-small" onClick={dismissError}>
                        Dismiss
                    </button>
                </div>
            ) : null}
            <div className="ou-body">{children}</div>
        </>
    );
}

const stack = ({ props, children }: ElementProps) => (
    <div
        className="ou-stack"
        style={{
            flexDirection: props.direction === "horizontal" ? "row" : "column",
            gap: props.gap ?? (props.direction === "horizontal" ? 8 : 12),
            padding: props.padding,
            alignItems:
                { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch" }[
                    props.align as string
                ] ?? (props.direction === "horizontal" ? "center" : "stretch"),
            justifyContent: {
                start: "flex-start",
                center: "center",
                end: "flex-end",
                between: "space-between",
            }[props.justify as string],
            flexWrap: props.wrap ? "wrap" : undefined,
            minHeight: 0,
        }}
    >
        {children}
    </div>
);

const components: Catalog["components"] = {
    stack,
    grid: ({ props, children }) => (
        <div
            className="ou-grid"
            style={{
                gap: props.gap ?? 12,
                gridTemplateColumns: `repeat(auto-fill, minmax(${props.minColumnWidth ?? 180}px, 1fr))`,
            }}
        >
            {children}
        </div>
    ),
    scroll: ({ props, children }) => (
        <div className="ou-scroll">
            <InScrollContext.Provider value={true}>
                <div
                    className="ou-stack"
                    style={{ flexDirection: "column", gap: props.gap ?? 20, padding: props.padding ?? 20 }}
                >
                    {children}
                </div>
            </InScrollContext.Provider>
        </div>
    ),
    section: ({ props, children, render }) => (
        <section className="ou-section">
            <header>
                <h3>{props.title}</h3>
                {render(props.trailing as ElementsValue | undefined)}
            </header>
            {children}
        </section>
    ),
    card: ({ props, children, run, preload }) => {
        const press = props.press as CommandsValue | undefined;
        return (
            <div
                className="ou-card"
                style={{ padding: props.padding ?? 0, ...transitionStyle(props.transition) }}
                {...(press
                    ? {
                          role: "button",
                          tabIndex: 0,
                          onClick: () => run(press),
                          onPointerEnter: () => preload(press),
                          onPointerDown: () => preload(press),
                          onKeyDown: onKey(() => run(press)),
                      }
                    : {})}
            >
                {children}
            </div>
        );
    },
    text: ({ props }) => (
        <span
            className={`ou-text-${props.variant ?? "body"} ${tone(props.tone)} ${props.lines ? "ou-lines" : ""}`}
            style={props.lines ? { WebkitLineClamp: props.lines } : undefined}
        >
            {formatValue(props.value, props.format)}
        </span>
    ),
    badge: ({ props }) =>
        props.label === undefined || props.label === null ? null : (
            <span className={`ou-badge ${tone(props.tone)}`}>{String(props.label)}</span>
        ),
    avatar: ({ props }) => {
        const size = { small: 22, medium: 30, large: 44 }[(props.size as string) ?? "medium"] ?? 30;
        const name = typeof props.name === "string" ? props.name : "";
        return (
            <span
                className="ou-avatar"
                title={name}
                style={{
                    width: size,
                    height: size,
                    fontSize: size * 0.4,
                    background: props.color ?? avatarColor(name),
                }}
            >
                {initials(name)}
            </span>
        );
    },
    stat: ({ props, run, preload }) => {
        const press = props.press as CommandsValue | undefined;
        return (
            <div
                className="ou-card ou-stat"
                {...(press
                    ? {
                          role: "button",
                          tabIndex: 0,
                          onClick: () => run(press),
                          onPointerEnter: () => preload(press),
                          onPointerDown: () => preload(press),
                          onKeyDown: onKey(() => run(press)),
                      }
                    : {})}
            >
                <span className="ou-stat-label">{props.label}</span>
                <span className={`ou-stat-value ${tone(props.tone)}`}>{numberText(props.value ?? "—")}</span>
                {props.caption ? <span className="ou-text-caption">{props.caption}</span> : null}
            </div>
        );
    },
    progress: ({ props }) => (
        <div className="ou-field">
            {props.label ? <span className="ou-text-caption">{props.label}</span> : null}
            <div className="ou-progress">
                <div
                    style={{
                        width: `${Math.round(Math.max(0, Math.min(1, Number(props.value ?? 0))) * 100)}%`,
                    }}
                />
            </div>
        </div>
    ),
    barChart: ({ props, render, resolveSlot }) => {
        const items = (props.items as Record<string, unknown>[] | undefined) ?? [];
        const as = props.as as string;
        const max = Math.max(
            1,
            ...items.map((item) => Number(resolveSlot(props.bar as ElementsValue, { [as]: item }).value ?? 0))
        );
        return (
            <div className="ou-bars">
                <BarScale.Provider value={max}>
                    {items.map((item, index) => (
                        <div key={index}>{render(props.bar as ElementsValue, { [as]: item })}</div>
                    ))}
                </BarScale.Provider>
            </div>
        );
    },
    bar: Bar,
    empty: ({ props }) => (
        <div className="ou-empty">
            <strong>{props.title}</strong>
            {props.message}
        </div>
    ),
    list: List,
    listItem: ListItem,
    swipeAction: ({ props, run }) => (
        <button
            type="button"
            className={tone(props.tone ?? "neutral")}
            onClick={(event) => {
                event.stopPropagation();
                run(props.press as CommandsValue);
            }}
        >
            {props.label}
        </button>
    ),
    button: ({ props, run, preload }) => (
        <button
            type="button"
            className={`ou-button ou-${props.variant ?? "secondary"} ${tone(props.tone)}`}
            disabled={props.disabled === true}
            onClick={() => run(props.press as CommandsValue)}
            onPointerEnter={() => preload(props.press as CommandsValue)}
        >
            {props.label}
        </button>
    ),
    textInput: TextInput,
    segmented: ({ props, set }) => (
        <div className="ou-segmented" role="group">
            {(props.options as { value: string; label: string }[]).map((option) => (
                <button
                    key={option.value}
                    type="button"
                    aria-pressed={props.bind === option.value}
                    onClick={() => set("bind", option.value)}
                >
                    {option.label}
                </button>
            ))}
        </div>
    ),
    toggle: ({ props, set }) => (
        <label className="ou-toggle">
            <input
                type="checkbox"
                checked={props.bind === true}
                onChange={(event) => set("bind", event.target.checked)}
            />
            {props.label}
        </label>
    ),
    sheet: Sheet,
    actionForm: ({ props, children, locals }) => (
        <ActionFormProvider props={props}>
            <ActionForm label={props.submitLabel as string} locals={locals}>
                {children}
            </ActionForm>
        </ActionFormProvider>
    ),
    textField: TextField,
    choiceField: ChoiceField,
    option: () => null,
    hero: ({ props, render }) => (
        <div className="ou-hero" style={transitionStyle(props.transition)}>
            {render(props.leading as ElementsValue | undefined)}
            <div className="ou-hero-text">
                <span className="ou-hero-title">{props.title}</span>
                {props.subtitle ? <span className="ou-hero-subtitle">{props.subtitle}</span> : null}
            </div>
            {render(props.trailing as ElementsValue | undefined)}
        </div>
    ),
    island: ({ props }) => (
        <div className="ou-island" style={{ height: props.height ?? 160 }}>
            <strong>{props.title}</strong>
            <span className="ou-text-mono">island · {props.src}</span>
            <span className="ou-text-caption">
                A sandboxed web app with its own LiveOntology port (stub).
            </span>
        </div>
    ),
};

const BarScale = createContext(1);
function Bar({ props, run, preload }: ElementProps) {
    const max = useContext(BarScale);
    const value = Number(props.value ?? 0);
    const press = props.press as CommandsValue | undefined;
    return (
        <div
            className="ou-bar"
            {...(press
                ? {
                      role: "button",
                      tabIndex: 0,
                      onClick: () => run(press),
                      onPointerEnter: () => preload(press),
                      onPointerDown: () => preload(press),
                      onKeyDown: onKey(() => run(press)),
                  }
                : {})}
        >
            <span className="ou-bar-label">{props.label ?? "None"}</span>
            <div className="ou-bar-track">
                <div
                    className={`ou-bar-fill ${tone(props.tone)}`}
                    style={{ width: `${(value / max) * 100}%` }}
                />
            </div>
            <span className="ou-bar-value">{numberText(value)}</span>
        </div>
    );
}

function List({ props, render }: ElementProps) {
    const inScroll = useContext(InScrollContext);
    const { instance } = useScreen();
    const items = (props.items as Record<string, unknown>[] | undefined) ?? [];
    const as = props.as as string;
    const rowHeight = (props.rowHeight as number | undefined) ?? 60;
    // A callback ref: the list mounts its scroller only once it has rows.
    const [node, setNode] = useState<HTMLDivElement | null>(null);
    const [window, setWindow] = useState({ top: 0, height: 800 });
    useEffect(() => {
        if (!node || inScroll) return;
        const update = () => setWindow({ top: node.scrollTop, height: node.clientHeight });
        update();
        node.addEventListener("scroll", update, { passive: true });
        const observer = new ResizeObserver(update);
        observer.observe(node);
        return () => {
            node.removeEventListener("scroll", update);
            observer.disconnect();
        };
    }, [node, inScroll]);
    const overscan = 6;
    const start = inScroll ? 0 : Math.max(0, Math.floor(window.top / rowHeight) - overscan);
    const end = inScroll
        ? items.length
        : Math.min(items.length, Math.ceil((window.top + window.height) / rowHeight) + overscan);
    // Near the end of a full page, ask for the next one.
    const query = props.query as string | undefined;
    const limit = query
        ? (instance.queries().find((q) => q.name === query)?.query.page?.limit ?? undefined)
        : undefined;
    useEffect(() => {
        if (query && limit !== undefined && items.length >= limit && end >= items.length - overscan)
            instance.loadMore(query, (props.pageSize as number | undefined) ?? 50);
    }, [query, limit, items.length, end, instance, props.pageSize]);
    if (!items.length && props.empty) return <>{render(props.empty as ElementsValue)}</>;
    const rows: ReactNode[] = [];
    for (let index = start; index < end; index++) {
        const item = items[index]!;
        const key = String(item[props.key as string] ?? index);
        rows.push(
            <div
                key={key}
                className="ou-row"
                style={inScroll ? undefined : { top: index * rowHeight, height: rowHeight }}
            >
                {render(props.row as ElementsValue, { [as]: item })}
            </div>
        );
    }
    return (
        <div ref={setNode} className={`ou-list ${inScroll ? "ou-inline" : ""}`}>
            {props.header ? render(props.header as ElementsValue) : null}
            <div
                className="ou-list-inner"
                style={inScroll ? undefined : { height: items.length * rowHeight }}
            >
                {rows}
            </div>
        </div>
    );
}

function ListItem({ props, render, run }: ElementProps) {
    const press = props.press as CommandsValue | undefined;
    const leading = props.swipeLeading as ElementsValue | undefined;
    const trailing = props.swipeTrailing as ElementsValue | undefined;
    const [offset, setOffset] = useState(0);
    const drag = useRef<{ x: number; base: number } | null>(null);
    return (
        <>
            {trailing ? <div className="ou-swipe">{render(trailing)}</div> : null}
            {leading ? <div className="ou-swipe ou-leading">{render(leading)}</div> : null}
            <div
                className="ou-item"
                data-press={press ? "" : undefined}
                role={press ? "button" : undefined}
                tabIndex={press ? 0 : undefined}
                style={{
                    transform: offset ? `translateX(${offset}px)` : undefined,
                    ...transitionStyle(props.transition),
                }}
                onPointerDown={(event) => {
                    if (event.pointerType === "mouse") return;
                    drag.current = { x: event.clientX, base: offset };
                }}
                onPointerMove={(event) => {
                    if (!drag.current) return;
                    const next = drag.current.base + event.clientX - drag.current.x;
                    setOffset(Math.max(trailing ? -180 : 0, Math.min(leading ? 180 : 0, next)));
                }}
                onPointerUp={() => {
                    drag.current = null;
                    setOffset((current) => (current < -60 ? -160 : current > 60 ? 160 : 0));
                }}
                onClick={() => (offset ? setOffset(0) : press && run(press))}
                onKeyDown={press ? onKey(() => run(press)) : undefined}
            >
                {render(props.leading as ElementsValue | undefined)}
                <div className="ou-item-text">
                    <span className="ou-item-title">{props.title}</span>
                    {props.subtitle ? <span className="ou-item-subtitle">{props.subtitle}</span> : null}
                </div>
                <div className="ou-item-trailing">{render(props.trailing as ElementsValue | undefined)}</div>
            </div>
            {trailing && !offset ? (
                <div className="ou-hover-actions ou-swipe-hover">{render(trailing)}</div>
            ) : null}
        </>
    );
}

/** The host owns the text while it is edited; the bound state changes as typing pauses. */
function TextInput({ props, set }: ElementProps) {
    const [text, setText] = useState(String(props.bind ?? ""));
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const commit = (value: string) => set("bind", value);
    return (
        <input
            className="ou-input"
            type="search"
            value={text}
            placeholder={props.placeholder}
            style={{ maxWidth: 280 }}
            onChange={(event) => {
                setText(event.target.value);
                if (props.commit === "submit") return;
                clearTimeout(timer.current);
                const value = event.target.value;
                timer.current = setTimeout(() => commit(value), 200);
            }}
            onKeyDown={(event) => event.key === "Enter" && commit(text)}
        />
    );
}

function Sheet({ id, props, children }: ElementProps) {
    const { snapshot, instance } = useScreen();
    if (snapshot.sheet !== id) return null;
    return (
        <div className="ou-sheet-backdrop" onClick={() => instance.closeSheet()} role="presentation">
            <div
                className="ou-sheet"
                role="dialog"
                aria-label={props.title}
                onClick={(event) => event.stopPropagation()}
            >
                <header>
                    <h2>{props.title}</h2>
                    <button
                        type="button"
                        className="ou-button ou-plain ou-small"
                        onClick={() => instance.closeSheet()}
                    >
                        Close
                    </button>
                </header>
                <div>{children}</div>
            </div>
        </div>
    );
}

function ActionForm({
    label,
    locals,
    children,
}: {
    readonly label: string;
    readonly locals: Readonly<Record<string, unknown>>;
    readonly children: ReactNode;
}) {
    const submit = useFormSubmit(locals);
    return (
        <form
            className="ou-form"
            onSubmit={(event) => {
                event.preventDefault();
                void submit();
            }}
        >
            {children}
            <div>
                <button type="submit" className="ou-button ou-primary">
                    {label}
                </button>
            </div>
        </form>
    );
}

function TextField({ props }: ElementProps) {
    const parameter = props.parameter as string;
    useSeedFormField(parameter, props.initial);
    const [value, setValue] = useFormField(parameter, props.initial);
    const Input = props.multiline ? "textarea" : "input";
    return (
        <div className="ou-field">
            <label htmlFor={`field-${parameter}`}>{props.label}</label>
            <Input
                id={`field-${parameter}`}
                className="ou-input"
                value={String(value ?? "")}
                placeholder={props.placeholder}
                onChange={(event) => setValue(event.target.value)}
            />
        </div>
    );
}

function ChoiceField({ props, resolveSlot }: ElementProps) {
    const parameter = props.parameter as string;
    useSeedFormField(parameter, props.initial);
    const [value, setValue] = useFormField(parameter, props.initial);
    const options = choiceOptions(props, resolveSlot);
    const selected = options.findIndex((option) => option.value === value);
    return (
        <div className="ou-field">
            <label htmlFor={`field-${parameter}`}>{props.label}</label>
            <select
                id={`field-${parameter}`}
                className="ou-input"
                value={selected < 0 ? "" : String(selected)}
                onChange={(event) =>
                    setValue(
                        event.target.value === "" ? undefined : options[Number(event.target.value)]?.value
                    )
                }
            >
                <option value="">—</option>
                {options.map((option, index) => (
                    <option key={index} value={index}>
                        {option.label}
                    </option>
                ))}
            </select>
        </div>
    );
}

export const domCatalog: Catalog = {
    name: "react-dom",
    compatibilityDate: "2026-12-01",
    components,
    Shell,
    ScreenFrame,
    Unknown: ({ type }) => <span className="ou-unknown">Unsupported element: {type}</span>,
    Loading: () => (
        <div className="ou-screen-loading" role="status">
            Loading…
        </div>
    ),
    ErrorView: ({ error }) => (
        <div className="ou-empty" role="alert">
            <strong>{error.kind === "NotFound" ? "Not found" : "Couldn't load this"}</strong>
            {error.message}
        </div>
    ),
    transition: (update, transition) => {
        const start = (document as Document & { startViewTransition?: (cb: () => void) => unknown })
            .startViewTransition;
        if (!start || !transition || matchMedia("(prefers-reduced-motion: reduce)").matches) return update();
        start.call(document, () => flushSync(update));
    },
    confirm: (message) => Promise.resolve(globalThis.confirm(message)),
};
