/**
 * LiveOntology views served from another thread: a worker holds the views (their replicas,
 * collections and live queries), and the UI thread holds proxies that send queries and actions
 * and receive only result rows.
 *
 * Live queries are evaluated where the data is, so the UI thread does no query work: it receives
 * each query's latest result, and shares the parts that didn't change with the previous result,
 * so unchanged rows keep their identity for React.
 *
 * Any port that carries JSON-like messages works: a web `Worker` or `MessagePort` (`messagePort`),
 * or an `@party-stack/expo-worker` port on iOS and Android. Values cross as the port copies them:
 * with an Expo worker that is JSON, so results and parameters must be JSON values.
 */
import { inputValuesKey, LiveQueryStore, makeLiveQuery } from "./live/liveQuery/liveQuery.js";
import type { LiveOntology, OntologyDefinition } from "./live/LiveOntology.js";
import type { LiveQuery, LiveQueryState } from "./live/liveQuery/liveQuery.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

/** A two-way message channel. */
export interface LiveOntologyPort {
    readonly postMessage: (message: unknown) => void;
    /** Calls `onMessage` for each message; returns an unsubscribe function. */
    readonly subscribe: (onMessage: (message: unknown) => void) => () => void;
}

/** A port over a web `Worker`, `MessagePort`, or a worker's own global scope. */
export function messagePort(target: {
    postMessage(message: unknown): void;
    addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
    removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
    start?: () => void;
}): LiveOntologyPort {
    return {
        postMessage: (message) => target.postMessage(message),
        subscribe: (onMessage) => {
            const listener = (event: MessageEvent) => onMessage(event.data);
            target.addEventListener("message", listener);
            target.start?.();
            return () => target.removeEventListener("message", listener);
        },
    };
}

/** What a UI needs from a view: its definition, live queries, actions and functions. */
export type LiveQueryOntology<Ontology extends OntologyDefinition = OntologyDefinition> = Pick<
    LiveOntology<Ontology>,
    "ir" | "liveQuery" | "actions" | "functions"
>;

/** A view served from another thread. */
export type RemoteLiveOntology<Ontology extends OntologyDefinition = OntologyDefinition> =
    LiveQueryOntology<Ontology> & { readonly cleanup: () => Promise<void> };

type WireError = { readonly name: string; readonly message: string };
type WireState =
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly data: unknown }
    | { readonly status: "error"; readonly error: WireError };
type Request =
    | { readonly t: "hello" }
    | {
          readonly t: "open";
          readonly id: number;
          readonly ontology: string;
          readonly document: QueryDocument;
          readonly inputs: Readonly<Record<string, unknown>>;
      }
    | { readonly t: "close"; readonly id: number }
    | {
          readonly t: "call";
          readonly id: number;
          readonly ontology: string;
          readonly target: "actions" | "functions";
          readonly name: string;
          readonly method?: "resolveParameters" | "validate" | "validateDraft";
          readonly args: readonly unknown[];
      };
type Response =
    | { readonly t: "hello"; readonly ontologies: Readonly<Record<string, OntologyIR>> }
    | { readonly t: "hello"; readonly error: WireError }
    | { readonly t: "state"; readonly id: number; readonly state: WireState }
    | { readonly t: "result"; readonly id: number; readonly value: unknown }
    | { readonly t: "result"; readonly id: number; readonly error: WireError };

const wireError = (error: unknown): WireError =>
    error instanceof Error
        ? { name: error.name, message: error.message }
        : { name: "Error", message: String(error) };
const fromWire = (error: WireError) => Object.assign(new Error(error.message), { name: error.name });

/** Views to serve, by name. Any ontology's views: the port carries untyped values. */
// oxlint-disable-next-line typescript/no-explicit-any -- views of any ontology.
export type ServedOntologies = Readonly<Record<string, LiveQueryOntology<any>>>;

/**
 * Serves views over `port`, in the thread that holds them. Pass a promise to start listening
 * before the views open: requests wait for them. Returns a function that stops serving.
 */
export function serveLiveOntologies(
    views: ServedOntologies | Promise<ServedOntologies>,
    port: LiveOntologyPort
): () => void {
    const opened = Promise.resolve(views);
    opened.catch(() => {});
    const open = new Map<number, () => void>();
    const post = (message: Response) => port.postMessage(message);
    const handle = async (request: Request) => {
        switch (request.t) {
            case "hello":
                try {
                    const all = await opened;
                    post({
                        t: "hello",
                        ontologies: Object.fromEntries(
                            Object.entries(all).map(([name, view]) => [name, view.ir])
                        ),
                    });
                } catch (error) {
                    post({ t: "hello", error: wireError(error) });
                }
                return;
            case "open": {
                const view = (await opened)[request.ontology];
                let query: LiveQuery<unknown>;
                try {
                    if (!view)
                        throw new Error(`No ontology named ${JSON.stringify(request.ontology)} is served.`);
                    query = view.liveQuery(request.document, { inputs: request.inputs });
                } catch (error) {
                    post({ t: "state", id: request.id, state: { status: "error", error: wireError(error) } });
                    return;
                }
                // Send the latest state once per turn: a burst of changes crosses once.
                let sent: LiveQueryState<unknown> | undefined;
                let scheduled = false;
                const send = () => {
                    if (scheduled) return;
                    scheduled = true;
                    queueMicrotask(() => {
                        scheduled = false;
                        if (!open.has(request.id)) return;
                        const state = query.get();
                        if (state === sent) return;
                        sent = state;
                        post({
                            t: "state",
                            id: request.id,
                            state:
                                state.status === "error"
                                    ? { status: "error", error: wireError(state.error) }
                                    : state,
                        });
                    });
                };
                open.set(request.id, query.subscribe(send));
                send();
                return;
            }
            case "close":
                open.get(request.id)?.();
                open.delete(request.id);
                return;
            case "call": {
                try {
                    const view = (await opened)[request.ontology];
                    const target = view?.[request.target] as
                        | Record<string, ((...args: unknown[]) => Promise<unknown>) & Record<string, any>>
                        | undefined;
                    const callable = target?.[request.name];
                    if (!callable)
                        throw new Error(
                            `Unknown ${request.target.slice(0, -1)} ${JSON.stringify(request.name)}.`
                        );
                    const value = await (request.method
                        ? callable[request.method](...request.args)
                        : callable(...request.args));
                    post({ t: "result", id: request.id, value });
                } catch (error) {
                    post({ t: "result", id: request.id, error: wireError(error) });
                }
            }
        }
    };
    const unsubscribe = port.subscribe((message) => void handle(message as Request));
    return () => {
        unsubscribe();
        for (const off of open.values()) off();
        open.clear();
    };
}

/** Reuses the parts of `previous` that equal `next`, so unchanged rows keep their identity. */
export function shareResult(previous: unknown, next: unknown): unknown {
    if (previous === next || typeof next !== "object" || next === null) return next;
    if (typeof previous !== "object" || previous === null) return next;
    if (Array.isArray(next)) {
        if (!Array.isArray(previous)) return next;
        // Rows usually keep their place; when they move, find them by value.
        let byValue: Map<string, unknown> | undefined;
        const result = next.map((item, index) => {
            const shared = shareResult(previous[index], item);
            if (shared === previous[index] || typeof item !== "object" || item === null) return shared;
            byValue ??= new Map(previous.map((old) => [JSON.stringify(old), old]));
            return byValue.get(JSON.stringify(item)) ?? shared;
        });
        return result.length === previous.length && result.every((item, i) => item === previous[i])
            ? previous
            : result;
    }
    if (Array.isArray(previous)) return next;
    const keys = Object.keys(next);
    let same = keys.length === Object.keys(previous).length;
    const result: Record<string, unknown> = {};
    for (const key of keys) {
        const value = shareResult(
            (previous as Record<string, unknown>)[key],
            (next as Record<string, unknown>)[key]
        );
        result[key] = value;
        if (value !== (previous as Record<string, unknown>)[key]) same = false;
    }
    return same ? previous : result;
}

/**
 * Proxies for the views another thread serves over `port`, by the names it serves them under.
 * Each proxy's `liveQuery` handles behave as a local view's: shared per query and the input
 * values it reads, and retained `retainMs` after their last subscriber.
 */
export async function connectLiveOntologies(
    port: LiveOntologyPort,
    options: { readonly retainMs?: number } = {}
): Promise<Readonly<Record<string, RemoteLiveOntology>>> {
    const retainMs = options.retainMs ?? 10_000;
    let next = 0;
    const queries = new Map<number, RemoteQuery>();
    const calls = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
    let hello: ((message: Extract<Response, { t: "hello" }>) => void) | undefined;
    const post = (message: Request) => port.postMessage(message);

    class RemoteQuery extends LiveQueryStore<Record<string, unknown>> {
        constructor(
            readonly id: number,
            release: () => void
        ) {
            super(retainMs, release);
        }
        receive(state: WireState) {
            if (state.status === "error") this.set({ status: "error", error: fromWire(state.error) });
            else if (state.status === "ready") {
                const previous = this.get();
                const data = shareResult(previous.status === "ready" ? previous.data : undefined, state.data);
                this.set({ status: "ready", data: data as Record<string, unknown> });
            }
        }
    }

    const unsubscribe = port.subscribe((raw) => {
        const message = raw as Response;
        switch (message.t) {
            case "hello":
                return hello?.(message);
            case "state":
                return queries.get(message.id)?.receive(message.state);
            case "result": {
                const call = calls.get(message.id);
                calls.delete(message.id);
                if ("error" in message) call?.reject(fromWire(message.error));
                else call?.resolve(message.value);
            }
        }
    });
    const served = await new Promise<Extract<Response, { t: "hello" }>>((resolve) => {
        hello = resolve;
        post({ t: "hello" });
    });
    if ("error" in served) {
        unsubscribe();
        throw fromWire(served.error);
    }

    const call = (request: Omit<Extract<Request, { t: "call" }>, "id" | "t">) =>
        new Promise<unknown>((resolve, reject) => {
            const id = next++;
            calls.set(id, { resolve, reject });
            post({ t: "call", ...request, id });
        });
    // The port is released when every view is cleaned up.
    let remaining = Object.keys(served.ontologies).length;
    return Object.fromEntries(
        Object.entries(served.ontologies).map(([name, ir]) => {
            let closed = false;
            const handles = new Map<string, RemoteQuery>();
            const documentKeys = new WeakMap<object, string>();
            const document = (document: QueryDocument, inputs: Readonly<Record<string, unknown>>) => {
                if (closed) throw new Error("This LiveOntology is closed.");
                let documentKey = documentKeys.get(document);
                if (documentKey === undefined)
                    documentKeys.set(document, (documentKey = JSON.stringify(document)));
                const key = `${documentKey}|${inputValuesKey(document, inputs)}`;
                let query = handles.get(key);
                if (!query) {
                    const id = next++;
                    query = new RemoteQuery(id, () => {
                        handles.delete(key);
                        queries.delete(id);
                        query!.dispose();
                        post({ t: "close", id });
                    });
                    handles.set(key, query);
                    queries.set(id, query);
                    post({ t: "open", id, ontology: name, document, inputs });
                }
                return query;
            };
            const proxy = (target: "actions" | "functions") =>
                new Proxy(
                    {},
                    {
                        get: (_, key) => {
                            if (typeof key !== "string") return undefined;
                            const invoke = (...args: unknown[]) =>
                                call({ ontology: name, target, name: key, args });
                            return Object.assign(invoke, {
                                resolveParameters: (...args: unknown[]) =>
                                    call({
                                        ontology: name,
                                        target,
                                        name: key,
                                        method: "resolveParameters",
                                        args,
                                    }),
                                validate: (...args: unknown[]) =>
                                    call({ ontology: name, target, name: key, method: "validate", args }),
                                validateDraft: (...args: unknown[]) =>
                                    call({
                                        ontology: name,
                                        target,
                                        name: key,
                                        method: "validateDraft",
                                        args,
                                    }),
                            });
                        },
                    }
                );
            const view: RemoteLiveOntology = {
                ir,
                liveQuery: makeLiveQuery(document) as LiveOntology["liveQuery"],
                actions: proxy("actions") as LiveOntology["actions"],
                functions: proxy("functions") as LiveOntology["functions"],
                cleanup: async () => {
                    if (closed) return;
                    closed = true;
                    for (const query of handles.values()) {
                        queries.delete(query.id);
                        query.dispose();
                        post({ t: "close", id: query.id });
                    }
                    handles.clear();
                    if (--remaining === 0) unsubscribe();
                },
            };
            return [name, view];
        })
    );
}
