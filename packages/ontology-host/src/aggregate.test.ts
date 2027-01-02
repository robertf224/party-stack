import {
    objectExecutor,
    aggregateRead,
    aggregateResult,
    queryData,
    BackendError,
    makeOntologyBackend,
} from "@party-stack/ontology-backend";
import {
    adapter,
    cachedProxy,
    compose,
    implementOntology,
    provide,
    proxy,
    schema as s,
} from "@party-stack/ontology-spec";
import { count, field, selectField, sub, eq, literal } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { Platform, MemoryRuntime } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { projectOntologyBackend } from "./authorization.js";
import { adapterProvider } from "./index.js";
import { makeHost } from "./index.js";

const Task = s.objectType({ primaryKey: "id", properties: { id: s.string() } });
const Event = s.objectType({ primaryKey: "id", properties: { id: s.string(), user: s.string() } });
const saved = s.ontology({ id: "saved", objectTypes: { Task } });
const events = s.ontology({ id: "events", objectTypes: { Event } });
const ui = s.ontology({ id: "home", objectTypes: { Task, Event } });
const grouped = {
    from: { source: { objectType: "Event" }, binding: "e" },
    groupBy: { binding: "g", keys: [] },
    select: [selectField("total", count())],
};
const summary = sub("totals", grouped);
const tasks = sub("tasks", {
    from: { source: { objectType: "Task" }, binding: "t" },
    select: [selectField("id", field("t", "id"))],
});

const visibleEvents = sub("events", {
    from: { source: { objectType: "Event" }, binding: "e" },
    where: eq(field("e", "user"), literal("alice")),
    select: [selectField("id", field("e", "id")), selectField("user", field("e", "user"))],
});

test.each(["none", "child", "composition"])(
    "only unrestricted groups can reach the native adapter (policy on %s)",
    async (policy) => {
        const restricted = policy !== "none";
        const source =
            policy === "child" ? { ...events, policy: { objects: { select: [visibleEvents] } } } : events;
        const surface =
            policy === "composition"
                ? { ...ui, policy: { objects: { select: [tasks, visibleEvents] } } }
                : ui;
        const app = provide(compose({ ontology: surface, imports: { saved, events } }), {
            saved: implementOntology(saved),
            events: adapter(source, "events"),
        });
        let scans = 0,
            groups = 0;
        const backend = makeOntologyBackend({
            ir: source,
            sourceId: "events",
            name: "events",
            action: () => undefined,
            execute: (document, settings) => {
                const grouped = aggregateRead(document);
                if (!grouped)
                    return objectExecutor(() => {
                        scans++;
                        return Effect.succeed({
                            complete: true,
                            rows: [
                                { key: "a", value: { id: "a", user: "alice" } },
                                { key: "b", value: { id: "b", user: "bob" } },
                            ],
                        });
                    })(document, settings);
                const query = grouped.query;
                groups++;
                return Effect.succeed({
                    rows: [{ [query.measures[0]!.name]: 2 }],
                    approximate: false,
                    truncated: false,
                }).pipe(Effect.flatMap((result) => aggregateResult(grouped.query, result)));
            },

            executeFunction: () => Effect.die("no functions"),
        });
        const result = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const host = yield* makeHost({
                        providers: [
                            adapterProvider("events", { version: "1", open: () => Effect.succeed(backend) }),
                        ],
                    });
                    yield* host.deploy("test", build(app));
                    const site = yield* host.bind("test", surface);
                    const home = yield* site.get({});
                    const ids = yield* home.projected({ objectTypes: { Event: ["id"] } });
                    const filtered = sub("totals", {
                        ...grouped,
                        where: eq(field("e", "user"), literal("bob")),
                    });
                    const rejected = yield* Effect.isFailure(queryData(ids.backend, { select: [filtered] }));
                    const partial = yield* queryData(ids.backend, { select: [summary] });
                    const partialGroups = groups;
                    const before = scans;
                    const result = yield* queryData(home.backend, { select: [tasks, summary] });
                    return { result, rejected, partial, partialGroups, scans: scans - before };
                }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
            )
        );
        const totals = [{ total: restricted ? 1 : 2 }];
        expect(result.rejected).toBe(true);
        expect(result.partial).toEqual({ totals });
        expect(result.partialGroups).toBe(0);
        expect(result.result).toEqual({ tasks: [], totals });
        expect(groups).toBe(restricted ? 0 : 1);
        expect(result.scans > 0).toBe(restricted);
    }
);

test("a provider may decline one group without losing bounded residual evaluation", async () => {
    let scans = 0;
    let failure: BackendError["kind"] = "NotImplemented";
    const backend = makeOntologyBackend({
        name: "events",
        sourceId: "events",
        ir: events,
        action: () => undefined,
        executeFunction: () => Effect.die("no functions"),
        execute: (document, settings) => {
            const grouped = aggregateRead(document);
            if (!grouped)
                return objectExecutor(() => {
                    scans++;
                    return Effect.succeed({
                        complete: true,
                        rows: [
                            { key: "a", value: { id: "a", user: "alice" } },
                            { key: "b", value: { id: "b", user: "bob" } },
                        ],
                    });
                })(document, settings);
            return Effect.fail(
                new BackendError({
                    operation: "group",
                    kind: failure,
                    message: "Unable to group",
                    retryable: false,
                })
            );
        },
    });
    const { backend: projection } = await Effect.runPromise(
        projectOntologyBackend({ ir: events, surface: events, context: {}, backend })
    );
    const query = { select: [summary] };
    expect(await Effect.runPromise(queryData(projection, query))).toEqual({ totals: [{ total: 2 }] });
    expect(scans).toBe(1);
    expect(
        await Effect.runPromise(
            Effect.isFailure(
                queryData(projection, query, { readLimits: { maxUnboundedRows: 1, maxOverfetchFactor: 1 } })
            )
        )
    ).toBe(true);
    const before = scans;
    failure = "Forbidden";
    expect(await Effect.runPromise(Effect.isFailure(queryData(projection, query)))).toBe(true);
    expect(scans).toBe(before);
});

test("delegated fragments preserve the narrower limits of the caller and provider", async () => {
    const limits: unknown[] = [];
    const backend = makeOntologyBackend({
        name: "events",
        sourceId: "events",
        ir: events,
        action: () => undefined,
        executeFunction: () => Effect.die("no functions"),
        readLimits: { maxOverfetchFactor: 2, maxUnboundedRows: 100 },
        execute: (_, settings) => {
            limits.push(settings?.readLimits);
            return Effect.succeed({ data: { totals: [{ total: 123 }] } });
        },
    });
    const { backend: projection } = await Effect.runPromise(
        projectOntologyBackend({ ir: events, surface: events, context: {}, backend })
    );
    expect(projection.requestBudget).toBeDefined();
    expect(projection.requestBudget).toBe(backend.requestBudget);
    const result = await Effect.runPromise(
        queryData(
            projection,
            { select: [summary] },
            { readLimits: { maxOverfetchFactor: 4, maxUnboundedRows: 16 } }
        )
    );
    expect(result).toEqual({ totals: [{ total: 123 }] });
    expect(limits).toEqual([{ maxOverfetchFactor: 2, maxUnboundedRows: 16 }]);
});

test("forward a native group through a nested composition, proxy, and cache without materializing the source", async () => {
    const calls: string[] = [];
    const backing = makeOntologyBackend({
        ir: events,
        name: "events",
        sourceId: "events",
        action: () => undefined,
        executeFunction: () => Effect.die("no functions"),
        supports: (document) => ({
            execute:
                document.select[0]?.kind === "sub" && document.select[0].value.query.groupBy
                    ? "exact"
                    : "unsupported",
            watch: "unsupported",
        }),
        execute: (document, options) => {
            calls.push("execute");
            expect(document.select).toHaveLength(1);
            expect(options?.readLimits?.maxUnboundedRows).toBe(2);
            return Effect.succeed({ data: { totals: [{ total: 25000 }] } });
        },
    });
    const source = provide(proxy(events), { upstream: adapter(events, "source") });
    const cached = provide(cachedProxy(events), { upstream: source });
    const inner = provide(compose({ id: "inner", imports: { events } }), { events: cached });
    const root = provide(compose({ id: "root", imports: { saved, inner: inner.ontology } }), {
        saved: implementOntology(saved),
        inner,
    });
    const result = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost({
                    providers: [
                        adapterProvider("source", { version: "1", open: () => Effect.succeed(backing) }),
                    ],
                });
                yield* host.deploy("nested", build(root));
                const access = yield* host.bind("nested", root.ontology);
                const opened = yield* access.get({});
                return yield* queryData(
                    opened.backend,
                    { select: [tasks, summary] },
                    { readLimits: { maxUnboundedRows: 2, maxOverfetchFactor: 1 } }
                );
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
    expect(result).toEqual({ tasks: [], totals: [{ total: 25000 }] });
    expect(calls).toEqual(["execute"]);
});
