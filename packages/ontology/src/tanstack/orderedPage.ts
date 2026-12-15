import { and, eq, gt, IR, isNull, isUndefined, or } from "@tanstack/db";
import type { LiveOntologyObjects } from "../live/LiveOntology.js";
import type { OntologyIR, OntologyObject } from "@party-stack/ontology-spec";
import type { Collection, LoadSubsetOptions } from "@tanstack/db";

type Key = string | number;

/** A position in the same filter and ordering. Missing sort values come last. */
export interface OrderedPageCursor {
    readonly key: Key;
    readonly value?: unknown;
}

export interface OrderedPageOptions<
    Row extends OntologyObject = OntologyObject,
    Name extends string = string,
> {
    readonly objectType: Name;
    /** Defaults to the primary key. Missing values sort last. */
    readonly orderBy?: keyof Row & string;
    readonly where?: IR.BasicExpression<boolean>;
    readonly limit: number;
    /** Use the preceding page's next cursor with the same filter and ordering. */
    readonly after?: OrderedPageCursor;
}

export interface OrderedPageSnapshot<Row> {
    readonly rows: readonly { readonly key: Key; readonly value: Row }[];
    /** False while the source is loading. Cached rows alone cannot prove that a page is complete. */
    readonly settled: boolean;
    /** Present only when another matching row is visible beyond this page. */
    readonly next?: OrderedPageCursor;
}

export interface OrderedPage<Row> {
    /** Inspect the rows currently in memory without acquiring source demand. */
    readonly current: () => OrderedPageSnapshot<Row>;
    /** Observe cached rows, source settlement and subsequent changes. Release on abort or unsubscribe. */
    readonly subscribe: (observer: {
        readonly next: (page: OrderedPageSnapshot<Row>) => void;
        readonly error: (cause: unknown) => void;
        readonly signal?: AbortSignal;
    }) => () => void;
}

function seek(primaryKey: string, field: string, cursor: OrderedPageCursor) {
    const later = gt(new IR.PropRef<Key>([primaryKey]), cursor.key);
    if (field === primaryKey) return later;
    const column = new IR.PropRef([field]);
    const missing = or(isUndefined(column), isNull(column));
    if (cursor.value == null) return and(missing, later);
    return or(gt(column, cursor.value), and(eq(column, cursor.value), later), missing);
}

/**
 * Prepare an ascending page with a stable primary-key tie breaker. Returns undefined
 * when the source cannot guarantee an exact bounded window. No unbounded fallback
 * is started. Pass a snapshot's next cursor to a new page for forward navigation.
 */
export function orderedPage<Types extends Record<string, OntologyObject>, Name extends keyof Types & string>(
    ontology: { readonly ir: OntologyIR; readonly objects: LiveOntologyObjects<Types> },
    options: OrderedPageOptions<Types[Name], Name>
): OrderedPage<Types[Name]> | undefined {
    const { objectType, where, limit, after } = options;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit >= Number.MAX_SAFE_INTEGER)
        throw new RangeError("An ordered page needs a positive integer limit with room for one extra row.");
    const definition = ontology.ir.objectTypes.find((type) => type.name === objectType);
    if (!definition) return;
    const collection = ontology.objects[objectType];
    const { primaryKey } = definition;
    const field = options.orderBy ?? primaryKey;
    const boundary = after && seek(primaryKey, field, after);
    const window = {
        where: where && boundary ? and(where, boundary) : (where ?? boundary),
        orderBy: (field === primaryKey ? [primaryKey] : [field, primaryKey]).map((name) => ({
            expression: new IR.PropRef([name]),
            compareOptions: { direction: "asc", nulls: "last", stringSort: "lexical" } as const,
        })),
        limit: limit + 1,
    };
    if (!collection?.config.sync.supportsOrderedWindow?.(window)) return;
    return pageSource<Types[Name]>(collection, field, window);
}

type Window = Required<Pick<LoadSubsetOptions, "limit" | "orderBy">> & Pick<LoadSubsetOptions, "where">;

function pageSource<Row extends OntologyObject>(
    collection: Collection<Row, Key>,
    field: string,
    window: Window
): OrderedPage<Row> {
    const read = (settled: boolean): OrderedPageSnapshot<Row> => {
        const changes = collection.currentStateAsChanges(window) ?? [];
        const rows = changes.slice(0, window.limit - 1).map(({ key, value }) => ({ key, value }));
        const last = rows.at(-1);
        const next =
            last && changes.length >= window.limit ? { key: last.key, value: last.value[field] } : undefined;
        return { rows, settled, next };
    };
    return {
        current: () => read(false),
        subscribe: (observer) => observe(collection, window, read, observer),
    };
}

function samePage<Row>(a: OrderedPageSnapshot<Row>, b: OrderedPageSnapshot<Row>) {
    return (
        a.settled === b.settled &&
        !!a.next === !!b.next &&
        a.rows.length === b.rows.length &&
        a.rows.every(({ key, value }, i) => b.rows[i]!.key === key && b.rows[i]!.value === value)
    );
}

function observe<Row extends OntologyObject>(
    collection: Collection<Row, Key>,
    window: Window,
    read: (settled: boolean) => OrderedPageSnapshot<Row>,
    { next, error, signal }: Parameters<OrderedPage<Row>["subscribe"]>[0]
) {
    let active = true;
    let previous: OrderedPageSnapshot<Row> | undefined;
    let current: ReturnType<typeof collection.subscribeChanges> | undefined;
    const stop = () => {
        if (!active) return;
        active = false;
        signal?.removeEventListener("abort", stop);
        current?.unsubscribe();
        current = undefined;
    };
    if (signal?.aborted) return stop;
    signal?.addEventListener("abort", stop, { once: true });
    const fail = (cause: unknown) => {
        if (!active) return;
        stop();
        error(cause);
    };

    function emit(settled: boolean) {
        let page;
        try {
            page = read(settled);
        } catch (cause) {
            return fail(cause);
        }
        // An optimistic deletion can hide the lookahead. Reacquire the same
        // finite window with fresh overlay headroom before retiring this one.
        if (settled && previous?.settled && previous.next && !page.next) {
            previous = undefined;
            const prior = current;
            start();
            prior?.unsubscribe();
            return;
        }
        if (previous && samePage(previous, page)) return;
        previous = page;
        next(page);
    }

    function start() {
        let settled = false;
        let queued = false;
        let subscription: typeof current;
        const reject = (cause: unknown) => {
            if (current === subscription) fail(cause);
        };
        const publish = () => {
            if (queued || !active) return;
            queued = true;
            queueMicrotask(() => {
                queued = false;
                if (active && current === subscription) emit(settled);
            });
        };
        try {
            subscription = collection.subscribeChanges(publish, {
                whereExpression: window.where,
                onLoadSubsetError: (event) => reject(event.error),
            });
            current = subscription;
            subscription.requestSnapshot({
                orderBy: window.orderBy,
                limit: window.limit,
                boundedPrefix: true,
                onLoadSubsetResult: (result) => {
                    void Promise.resolve(result).then(() => {
                        settled = true;
                        publish();
                    }, reject);
                },
            });
            publish();
        } catch (cause) {
            fail(cause);
        }
    }

    start();
    return stop;
}
