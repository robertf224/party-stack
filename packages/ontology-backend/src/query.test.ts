import { it } from "@effect/vitest";
import { Type as IRType, Expression as IRExpression } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import {
    related,
    local,
    user,
    contains,
    eq,
    and,
    gt,
    ilike,
    matches,
    lt,
    exists,
    input,
    or,
    field,
    literal,
    selectCase,
    selectField,
    sub,
    caseExpression,
} from "@party-stack/ontology-spec/query/ir";
import {
    evaluateQuery,
    eq as scanEq,
    and as scanAnd,
    or as scanOr,
    inArray,
    field as scanField,
    fieldExpression,
    inValues,
} from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect, Fiber, Queue, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vitest";
import { BackendError } from "./errors.js";
import { authorizeAction, policyView } from "./policy.js";
import {
    objectResult,
    objectExecutor,
    aggregateRead,
    aggregateResult,
    queryData,
    readObjects,
    objectRead,
    objectDocument,
    liveQuery,
    materializeQuery,
    retainQueryDemand,
    executeQuery,
    queryExecutor,
    makeOntologyBackend,
    referenceKeyHints,
} from "./query.js";
import { objectSubset } from "./subset.js";
import { compileObjectSubset, compileSubscription } from "./subset.js";
import { ownedFixture } from "./testing.js";
import { supportsActionRetry } from "./index.js";
import type { QueryReader } from "./query.js";
import type { OntologyIR, QueryDocument, Expression } from "@party-stack/ontology-spec";
import type { QueryPage } from "@party-stack/ontology-spec/query/ir";
import type { Query as Scan } from "@party-stack/ontology-storage";

const text = IRType.string({});
const p = (name: string, type: import("@party-stack/ontology-spec").TypeDef = text) => ({
    name,
    displayName: name,
    type,
});
const ir: OntologyIR = {
    types: [],
    actionTypes: [],
    functions: [],
    linkTypes: [
        {
            id: "issueProject",
            source: { objectType: "Issue", name: "issues", displayName: "Issues" },
            target: { objectType: "Project", name: "project", displayName: "Project" },
            foreignKey: "projectId",
            cardinality: "many",
        },
    ],
    user: IRType.string({}),
    objectTypes: [
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [p("id"), p("title"), p("admins", IRType.list({ elementType: text }))],
        },
        {
            name: "Issue",
            displayName: "Issue",
            pluralDisplayName: "Issues",
            primaryKey: "id",
            properties: [p("id"), p("projectId"), p("title"), p("rank", IRType.integer({})), p("secret")],
        },
    ],
};
const issueQuery = () => ({
    from: { source: related(local("p"), "issues"), binding: "i" },
    orderBy: [{ expression: field("i", "rank"), direction: "desc" as const }],
    page: { limit: 2 },
    select: [selectField("id", field("i", "id")), selectField("title", field("i", "title"))],
});
const document = (): QueryDocument => ({
    select: [
        sub("projects", {
            from: { source: { objectType: "Project" }, binding: "p" },
            where: contains(field("p", "admins"), user()),
            select: [
                selectField("id", field("p", "id")),
                sub("issues", issueQuery()),
                selectField("hasIssues", exists(issueQuery())),
            ],
        }),
    ],
});
function reader(data: Record<string, Record<string, unknown>[]>, definition = ir) {
    const calls: { objectType: string; query?: Scan }[] = [];
    const source: QueryReader = {
        ir: definition,
        loadSubset: (objectType, query) => {
            calls.push({ objectType, query });
            return Effect.succeed(
                evaluateQuery(
                    (data[objectType] ?? []).map((value) => ({ key: value.id as string, value })),
                    query ?? {}
                )
            );
        },
    };
    return { source, calls };
}
const projects = [
    { id: "a", title: "A", admins: ["user"] },
    { id: "b", title: "B", admins: [] },
];

it.effect("entity subscriptions plan all named roots and refuse partial coverage", () =>
    Effect.gen(function* () {
        const all = objectDocument([objectSubset("Issue"), objectSubset("Project")]);
        expect((yield* compileSubscription(ir, all)).subsets.map((s) => s.objectType)).toEqual([
            "Issue",
            "Project",
        ]);
        const issue = objectDocument(objectSubset("Issue"));
        for (const unsupported of [
            objectDocument(objectSubset("Issue"), ["title"]),
            document(),
            { select: [...issue.select, ...issue.select] },
            objectDocument([
                { from: { source: { ontology: "system", objectType: "PendingAction" }, binding: "row" } },
            ]),
        ]) {
            expect(yield* Effect.result(compileSubscription(ir, unsupported))).toMatchObject({
                _tag: "Failure",
                failure: { kind: "InvalidRequest" },
            });
        }
    })
);

it.effect("splits only declined roots and checks each plan before executing it", () =>
    Effect.gen(function* () {
        const planned: string[][] = [];
        const executed: string[][] = [];
        const watched: string[][] = [];
        const names = (doc: QueryDocument) => doc.select.map((s) => (s.kind === "sub" ? s.value.name : "?"));
        const adapter = makeOntologyBackend({
            ir,
            name: "roots",
            sourceId: "roots",
            action: () => undefined,
            executeFunction: () => Effect.die("unused"),
            supports: (doc) => {
                planned.push(names(doc));
                return { execute: doc.select.length <= 2 ? "exact" : "unsupported", watch: "exact" };
            },
            execute: (doc) => {
                executed.push(names(doc));
                return Effect.succeed({
                    data: Object.fromEntries(
                        doc.select.map((s) => {
                            if (s.kind !== "sub") throw new Error("Unexpected selection");
                            const filter = s.value.query.where;
                            const right = filter?.kind === "eq" ? filter.value.right : undefined;
                            return [
                                s.value.name,
                                [{ id: right?.kind === "literal" ? right.value.value : undefined }],
                            ];
                        })
                    ),
                });
            },
            watch: (doc) => {
                watched.push(names(doc));
                return Effect.succeed(Stream.never);
            },
        });
        const request = (id: string): QueryDocument => ({
            select: ["a", "b", "c"].map((name) =>
                sub(name, {
                    from: { source: { objectType: "Project" }, binding: "p" },
                    where: eq(field("p", "id"), literal(id)),
                    select: [selectField("id", field("p", "id"))],
                })
            ),
        });
        for (const id of ["p1", "p2"]) {
            expect(adapter.supports!(request(id))).toEqual({ execute: "unsupported", watch: "exact" });
            const result = yield* queryData(adapter, request(id));
            expect(result).toEqual({ a: [{ id }], b: [{ id }], c: [{ id }] });
            yield* adapter.watch!(request(id))!;
        }
        expect(planned).toEqual(expect.arrayContaining([["a", "b", "c"], ["a"], ["b", "c"]]));
        planned.length = 0;
        expect(executed).toEqual([["a"], ["b", "c"], ["a"], ["b", "c"]]);
        expect(watched).toEqual([
            ["a", "b", "c"],
            ["a", "b", "c"],
        ]);
        expect(
            (yield* Effect.result(
                queryData(adapter, {
                    select: [
                        sub("denied", {
                            from: { source: { objectType: "Missing" }, binding: "m" },
                            select: [selectField("id", field("m", "id"))],
                        }),
                    ],
                })
            ))._tag
        ).toBe("Failure");
        expect(planned).toEqual([]);
    })
);

it.effect("executes projections and coverage through one hook without publishing a partial proof", () =>
    Effect.gen(function* () {
        const calls: { columns?: readonly string[]; coverage: boolean }[] = [];
        const value = { id: "a", title: "A" };
        const provider = makeOntologyBackend({
            ir,
            name: "proof",
            sourceId: "proof",
            action: () => undefined,
            executeFunction: () => Effect.die("unused"),
            execute: (document, settings) => {
                const read = objectRead(document);
                calls.push({ columns: read?.select, coverage: !!settings.coverage });
                if (!settings.coverage || !read || read.select) return;
                return Effect.succeed(
                    objectResult({ complete: true, cursor: "after", rows: [{ key: "a", value }] })
                );
            },
        });
        const subset = objectSubset("Issue");
        const projection = objectDocument(subset, ["title"]);
        expect(yield* provider.execute(projection)).toEqual({ data: { rows: [{ title: "A" }] } });
        expect(calls[0]).toEqual({ columns: ["title"], coverage: false });
        expect(calls.at(-1)).toEqual({ columns: undefined, coverage: true });
        const before = calls.length;
        expect(yield* Effect.flip(provider.execute(projection, { coverage: true }))).toMatchObject({
            kind: "InvalidRequest",
        });
        expect(calls).toHaveLength(before);
        expect(yield* readObjects(provider, subset)).toEqual({
            complete: true,
            cursor: "after",
            rows: [{ key: "a", value }],
        });
        expect(calls).toHaveLength(before + 1);
    })
);

it.effect("rejects malformed and unsupported candidate evidence without broadening a failed read", () =>
    Effect.gen(function* () {
        for (const evidence of [
            { keys: [], complete: true },
            { keys: ["other"], complete: true },
            // Runtime validation still applies to JavaScript adapters.
            { keys: ["a"] } as { keys: string[]; complete: boolean },
            undefined,
        ]) {
            let attempts = 0;
            const provider = makeOntologyBackend({
                ir,
                name: "invalid",
                sourceId: "invalid",
                action: () => undefined,
                executeFunction: () => Effect.die("unused"),
                supports: () => ({ execute: "inexact", watch: "unsupported" }),
                execute: () =>
                    Effect.sync(() => {
                        attempts++;
                        return { data: { rows: [{ value: { id: "a" } }] }, coverage: evidence };
                    }),
            });
            const request = { ...objectSubset("Issue"), where: eq(field("row", "id"), literal("a")) };
            expect(yield* Effect.flip(readObjects(provider, request))).toMatchObject({
                kind: "InvalidResponse",
            });
            expect(attempts).toBe(1);
        }
    })
);

it.effect("checks literal-dependent support separately for reads and watches", () =>
    Effect.gen(function* () {
        const scans: boolean[] = [];
        const watches: boolean[] = [];
        const backend = makeOntologyBackend({
            ir,
            name: "prefix",
            sourceId: "prefix",
            action: () => undefined,
            executeFunction: () => Effect.die("unused"),
            supports: (doc) => {
                const filter = objectRead(doc)?.subset.where;
                const pattern = filter?.kind === "ilike" ? filter.value.right : undefined;
                const prefix = pattern?.kind === "literal" && pattern.value.value === "abc%";
                return {
                    execute: !filter || prefix ? "exact" : "unsupported",
                    watch: !filter || !prefix ? "exact" : "unsupported",
                };
            },
            watch: (doc) => {
                watches.push(Boolean(objectRead(doc)?.subset.where));
                return Effect.succeed(Stream.never);
            },
            execute: objectExecutor((subset) => {
                scans.push(Boolean(subset.where));
                return Effect.succeed({ complete: true, rows: [] });
            }),
        });
        const query = (pattern: string) => ({
            ...objectSubset("Issue"),
            where: ilike(field("row", "title"), literal(pattern)),
        });
        for (const pattern of ["abc%", "%abc"]) {
            const subset = query(pattern);
            yield* readObjects(backend, subset);
            yield* backend.watch!(objectDocument(subset))!;
        }
        expect(scans).toEqual([true, false]);
        expect(watches).toEqual([false, true]);
    })
);

it.effect("regex predicates and computed columns use the same scalar semantics before paging", () =>
    Effect.gen(function* () {
        const document: QueryDocument = {
            select: [
                sub("issues", {
                    from: { source: { objectType: "Issue" }, binding: "i" },
                    where: matches(field("i", "title"), literal("^T-[0-9]+$")),
                    page: { limit: 1, offset: 1 },
                    select: [
                        selectField("identifier", field("i", "id")),
                        selectField("flag", matches(field("i", "title"), literal("7$"))),
                    ],
                }),
            ],
        };
        const sample = ["T-no", "T-1", "prefixT-2", "T-7", "T-3"].map((title, i) => ({
            id: String(i),
            title,
        }));
        for (const strategy of ["planned", "reference"] as const) {
            const { source } = reader({ Issue: sample });
            const result = yield* executeQuery(document, { reader: source, strategy });
            expect(result.value).toEqual({ issues: [{ identifier: "3", flag: true }] });
        }
    })
);
it.effect("inexact scans retain filter columns and page only verified matches", () =>
    Effect.gen(function* () {
        const document: QueryDocument = {
            select: [
                sub("issues", {
                    from: { source: { objectType: "Issue" }, binding: "i" },
                    where: ilike(field("i", "title"), literal("abc%")),
                    page: { offset: 1, limit: 1 },
                    select: [selectField("id", field("i", "id"))],
                }),
            ],
        };
        const candidates = ["other abc", "abc def", "ABC xyz"].map((title, i) => ({
            key: String(i),
            value: { id: String(i), title },
        }));
        for (const cursor of [false, true]) {
            const backend = makeOntologyBackend({
                ir,
                name: "prefix",
                sourceId: "prefix",
                action: () => undefined,
                executeFunction: () => Effect.die("unused"),
                supports: (doc) => ({
                    execute: objectRead(doc)?.subset.where ? "inexact" : "unsupported",
                    candidatePaging: cursor ? "cursor" : undefined,
                    watch: "unsupported",
                }),

                execute: objectExecutor((subset, columns) => {
                    expect(columns).toContain("title");
                    if (!cursor) {
                        expect(subset.page).toBeUndefined();
                        return Effect.succeed({ complete: true, rows: candidates });
                    }
                    expect(subset.page?.offset).toBeUndefined();
                    if (subset.page?.after)
                        return Effect.succeed({ complete: true, rows: candidates.slice(2) });
                    expect(subset.page?.limit).toBe(2);
                    return Effect.succeed({
                        complete: true,
                        rows: candidates.slice(0, 2),
                        scannedThrough: { key: "1", values: [] },
                    });
                }),
            });
            expect(yield* queryData(backend, document)).toEqual({ issues: [{ id: "2" }] });
        }
    })
);

it.effect("a candidate before the requested cursor cannot fill the window", () =>
    Effect.gen(function* () {
        const backend = makeOntologyBackend({
            ir,
            name: "cursor",
            sourceId: "cursor",
            action: () => undefined,
            executeFunction: () => Effect.die("unused"),
            execute: objectExecutor((subset) =>
                subset.page?.after?.key === "b"
                    ? Effect.succeed({
                          complete: true,
                          rows: [{ key: "a", value: { id: "a" } }],
                          scannedThrough: { key: "c", values: [] },
                      })
                    : Effect.succeed({ complete: true, rows: [{ key: "d", value: { id: "d" } }] })
            ),
        });
        expect(
            yield* queryData(
                backend,
                objectDocument(objectSubset("Issue", { limit: 1, after: { key: "b", values: [] } }))
            )
        ).toEqual({ rows: [{ value: { id: "d" } }] });
    })
);

it.effect("a stuck candidate cursor cannot spin or publish an incomplete window", () =>
    Effect.gen(function* () {
        let pages = 0;
        const backend = makeOntologyBackend({
            ir,
            name: "stuck",
            sourceId: "stuck",
            action: () => undefined,
            executeFunction: () => Effect.die("unused"),
            execute: objectExecutor(() => {
                expect(++pages).toBeLessThan(3);
                return Effect.succeed({ complete: true, rows: [], scannedThrough: { key: "1", values: [] } });
            }),
        });
        expect(
            yield* readObjects(backend, objectSubset("Issue", { limit: 1 })).pipe(Effect.result)
        ).toMatchObject({
            _tag: "Failure",
            failure: { kind: "InvalidResponse" },
        });
    })
);

it.effect("a nested query watches all related sources or declines the entire watch", () =>
    Effect.gen(function* () {
        const watched: string[] = [];
        let available = true;
        const backend = makeOntologyBackend({
            execute: () => undefined,
            ir,
            name: "linked",
            sourceId: "linked",
            action: () => undefined,
            executeFunction: () => Effect.die("unused"),
            supports: (doc) => ({ execute: "unsupported", watch: objectRead(doc) ? "exact" : "unsupported" }),
            watch: (doc) => {
                const type = objectRead(doc)!.subset.from.source.objectType;
                if (!available && type === "Issue") return undefined;
                watched.push(type);
                return Effect.succeed(Stream.never);
            },
        });
        yield* backend.watch!(document())!;
        expect(watched).toEqual(["Project", "Issue"]);
        available = false;
        expect(backend.watch!(document())).toBeUndefined();
    })
);

it.effect("a failed watch registration ends observation without widening the request", () =>
    Effect.gen(function* () {
        const attempts: QueryDocument[] = [];
        const backend = makeOntologyBackend({
            execute: () => undefined,
            ir,
            name: "watch",
            sourceId: "watch",
            action: () => undefined,
            executeFunction: () => Effect.die("unused"),
            watch: (doc) => {
                attempts.push(doc);
                return Effect.fail(
                    new BackendError({
                        operation: "Watch",
                        kind: "NotImplemented",
                        retryable: false,
                        message: "Watch unavailable",
                    })
                );
            },
        });
        const request = document();
        expect(yield* liveQuery(backend, ir, request).pipe(Stream.runHead, Effect.result)).toMatchObject({
            _tag: "Failure",
            failure: { message: "Watch unavailable" },
        });
        expect(attempts).toEqual([request]);
    })
);

it.effect("ending a native view reports lost liveness even before a requested proof", () =>
    Effect.gen(function* () {
        const initial = {
            reset: true,
            completeness: "local" as const,
            roots: { projects: { kind: "value" as const, value: [] } },
        };
        for (const hasInitial of [false, true]) {
            const backend = makeOntologyBackend({
                execute: () => undefined,
                ir,
                name: "interrupted",
                sourceId: "interrupted",
                action: () => undefined,
                executeFunction: () => Effect.die("unused"),
                liveQuery: () => (hasInitial ? Stream.make(initial) : Stream.empty),
                watch: () => Effect.die("must not replan a view which already opened"),
            });
            const result = yield* liveQuery(backend, ir, document(), { waitFor: "complete" }).pipe(
                Stream.runHead,
                Effect.result
            );
            expect(result).toMatchObject({
                _tag: "Failure",
                failure: { kind: "Unavailable", retryable: true },
            });
            if (hasInitial) {
                const updates: boolean[] = [];
                const end = yield* liveQuery(backend, ir, document()).pipe(
                    Stream.runForEach((batch) =>
                        Effect.sync(() => {
                            updates.push(batch.reset);
                        })
                    ),
                    Effect.result
                );
                expect(updates).toEqual([true]);
                expect(end).toMatchObject({ _tag: "Failure", failure: { kind: "Unavailable" } });
            }
        }
    })
);

it.effect("a committed observation combines scoped journal and row watches before the first read", () =>
    Effect.gen(function* () {
        const hints = yield* Queue.unbounded<void>();
        let reads = 0;
        let watching = 0;
        const retained = new Set<number>();
        const acquire = (stream: Stream.Stream<void>) =>
            Effect.acquireRelease(
                Effect.sync(() => {
                    watching++;
                    return stream;
                }),
                () =>
                    Effect.sync(() => {
                        watching--;
                    })
            );
        const backend = makeOntologyBackend({
            ir,
            name: "combined",
            sourceId: "combined",
            context: { user: "user" },
            action: () => undefined,
            executeFunction: () => Effect.die("unused"),
            execute: () =>
                Effect.gen(function* () {
                    expect(watching).toBe(2);
                    expect([...retained]).toEqual(reads ? [reads] : []);
                    const key = ++reads;
                    yield* Effect.scoped(
                        retainQueryDemand(
                            Effect.acquireRelease(
                                Effect.sync(() => {
                                    retained.add(key);
                                }),
                                () =>
                                    Effect.sync(() => {
                                        retained.delete(key);
                                    })
                            )
                        )
                    );
                    expect([...retained]).toEqual(key === 1 ? [key] : [key - 1, key]);
                    if (reads < 3) yield* Queue.offer(hints, undefined);
                    return { data: { projects: [{ id: reads === 3 ? "2" : "1" }] } };
                }),
            changes: {
                mode: "journal",
                objectTypes: ["Project"],
                pull: () => Effect.die("unused"),
                watch: acquire(Stream.fromQueue(hints)),
            },
            watch: (doc) =>
                objectRead(doc)?.subset.from.source.objectType === "Issue"
                    ? acquire(Stream.never)
                    : undefined,
        });
        const unavailable = liveQuery({ ...backend, watch: undefined }, ir, document());
        expect(yield* Stream.runHead(unavailable).pipe(Effect.result)).toMatchObject({
            _tag: "Failure",
            failure: { kind: "NotImplemented" },
        });
        expect([watching, reads]).toEqual([0, 0]);
        // Bound the wire stream before materialization, which also hides empty updates.
        const updates = liveQuery(backend, ir, document()).pipe(Stream.take(2));
        const results = yield* Stream.runCollect(materializeQuery(updates));
        expect(retained.size).toBe(0);
        expect(reads).toBe(3); // An unchanged re-read must not publish another batch.
        expect(results).toEqual([{ projects: [{ id: "1" }] }, { projects: [{ id: "2" }] }]);
        expect(watching).toBe(0);
    })
);

it("plans wider reads independently of watches and applies a limit after the residual", async () => {
    const requests: string[] = [];
    const backend = makeOntologyBackend({
        ir,
        name: "wide",
        sourceId: "wide",
        action: () => undefined,
        executeFunction: () => Effect.die("unused"),
        supports: (query) => ({
            execute: objectRead(query)?.subset.where ? "unsupported" : "exact",
            watch: objectRead(query)?.subset.page ? "unsupported" : "exact",
        }),
        execute: objectExecutor((subset) => {
            expect(subset.where).toBeUndefined();
            expect(subset.page).toBeUndefined();
            requests.push("read");
            return Effect.succeed({
                complete: true,
                rows: [1, 2, 3].map((rank) => ({ key: String(rank), value: { id: String(rank), rank } })),
            });
        }),
        watch: (doc) => {
            const subset = objectRead(doc)!.subset;
            expect(subset.where).toBeDefined();
            expect(subset.page).toBeUndefined();
            requests.push("watch");
            return undefined;
        },
    });
    const subset = {
        from: { source: { objectType: "Issue" }, binding: "i" },
        where: gt(field("i", "rank"), literal(1)),
        page: { limit: 1 },
    };
    backend.watch!(objectDocument(subset));
    expect(
        await Effect.runPromise(
            queryData(backend, {
                select: [sub("rows", { ...subset, select: [selectField("rank", field("i", "rank"))] })],
            })
        )
    ).toEqual({ rows: [{ rank: 2 }] });
    expect(requests).toEqual(["watch", "read"]);
});
it("projects finite scans including local recheck inputs but never narrows replica loads", async () => {
    const selections: (readonly string[] | undefined)[] = [];
    const backend = makeOntologyBackend({
        ir,
        name: "projected",
        sourceId: "projected",
        execute: objectExecutor((_, select) => {
            selections.push(select);
            const row = { id: "i", title: "First", rank: 2, secret: "not requested" };
            return Effect.succeed({
                complete: true,
                rows: [
                    {
                        key: "i",
                        value: Object.fromEntries(
                            Object.entries(row).filter(([key]) => !select || select.includes(key))
                        ),
                    },
                ],
            });
        }),
        action: () => undefined,
        executeFunction: () => Effect.die("unused"),
    });
    const query = {
        select: [
            sub("issues", {
                from: { source: { objectType: "Issue" }, binding: "i" },
                where: gt(field("i", "rank"), literal(1)),
                select: [selectField("label", field("i", "title"))],
            }),
        ],
    };
    expect(await Effect.runPromise(queryData(backend, query))).toEqual({ issues: [{ label: "First" }] });
    expect(new Set(selections[0])).toEqual(new Set(["id", "title", "rank"]));
    const full = await Effect.runPromise(readObjects(backend, objectSubset("Issue")));
    expect(full.rows[0]?.value.secret).toBe("not requested");
    expect(selections[1]).toBeUndefined();
});
it("binds action operations and retry guarantees once per declared action", async () => {
    const names: string[] = [];
    const backend = makeOntologyBackend({
        ir: {
            ...ir,
            actionTypes: ["safe", "other"].map((name) => ({
                name,
                displayName: name,

                parameters: [],
            })),
        },
        name: "mixed",
        sourceId: "mixed",
        execute: () => Effect.die("unused"),
        executeFunction: () => Effect.die("unused"),
        action: (name) => {
            names.push(name);
            return {
                supportsIdempotency: name === "safe",
                apply: (request) => Effect.succeed({ operationId: request.id, outcome: "committed" }),
                resolveParameters: name === "safe" ? () => Effect.succeed({ name }) : undefined,
            };
        },
    });
    expect(backend.supportsIdempotency).toBe(false);
    expect(supportsActionRetry(backend, "safe")).toBe(true);
    expect(supportsActionRetry(backend, "other")).toBe(false);
    expect(await Effect.runPromise(backend.resolveActionParameters!("safe", {}))).toEqual({ name: "safe" });
    const apply = (name: string) =>
        Effect.runPromise(Effect.result(backend.applyAction({ name, id: "123", parameters: {} })));
    expect((await apply("safe"))._tag).toBe("Success");
    expect((await apply("toString"))._tag).toBe("Failure");
    expect(names).toEqual(["safe", "other"]);
});
it("backend queries use bound context and keep caller inputs separate", async () => {
    const source = reader({ Project: projects, Issue: [] }).source;
    const backend = makeOntologyBackend({
        ir,
        context: { user: "user" },
        name: "provider",
        sourceId: "provider",
        supportsIdempotency: false,
        execute: objectExecutor((request) =>
            compileObjectSubset(ir, request).pipe(
                Effect.flatMap((subset) => source.loadSubset(subset.objectType, subset.query)),
                Effect.map((rows) => ({ rows, complete: true }))
            )
        ),
        applyAction: () => Effect.die("unused"),
        executeFunction: () => Effect.die("unused"),
    });
    const query: QueryDocument = {
        ...document(),
        inputs: [p("user")],
        select: [
            ...document().select,
            selectField("principal", user()),
            selectField("argument", input("user")),
        ],
    };
    expect(await Effect.runPromise(queryData(backend, query, { inputs: { user: "spoofed" } }))).toEqual({
        projects: [{ id: "a", issues: [], hasIssues: false }],
        principal: "user",
        argument: "spoofed",
    });
    const incomplete = makeOntologyBackend({
        ...backend,
        ir,

        execute: objectExecutor(() => Effect.succeed({ rows: [], complete: false })),
    });
    expect(await Effect.runPromise(queryData(incomplete, document()).pipe(Effect.result))).toMatchObject({
        _tag: "Failure",
        failure: { kind: "InvalidResponse" },
    });
});

it("plans metadata predicates before paging and reads each visible field once", async () => {
    const calls: unknown[] = [];
    const definition: OntologyIR = {
        ...ir,
        context: undefined,
        objectTypes: [{ ...ir.objectTypes[0]!, properties: [p("id"), p("file", IRType.attachment({}))] }],
    };
    const backend = makeOntologyBackend({
        ir: definition,
        name: "metadata",
        sourceId: "metadata",
        supportsIdempotency: false,
        execute: objectExecutor((subset) =>
            Effect.sync(() => {
                expect(subset.page).toBeUndefined();
                return {
                    complete: true,
                    rows: ["a", "b", "c"].map((key) => ({ key, value: { id: key, file: { id: key } } })),
                };
            })
        ),
        attachments: {
            metadata: (file, opts) =>
                Effect.sync(() => {
                    calls.push([file.source, opts]);
                    return { size: file.id === "a" ? undefined : 12 };
                }),
            read: () => Effect.die("metadata must not read bytes"),
        },
        applyAction: () => Effect.die("unused"),
        executeFunction: () => Effect.die("unused"),
    });
    const size = IRExpression.metadata({ expression: field("p", "file"), field: "size" });
    const doc: QueryDocument = {
        select: [
            sub("files", {
                from: { source: { objectType: "Project" }, binding: "p" },
                where: gt(size, literal(10)),
                page: { limit: 1, offset: 1 },
                select: [selectField("id", field("p", "id")), selectField("length", size)],
            }),
        ],
    };
    expect(await Effect.runPromise(queryData(backend, doc))).toEqual({ files: [{ id: "c", length: 12 }] });
    // Even a complete source locator in an input cannot confer a row grant.
    const forged = await Effect.runPromise(
        Effect.result(
            queryData(
                backend,
                {
                    inputs: [p("file", IRType.attachment({}))],
                    select: [
                        selectField(
                            "size",
                            IRExpression.metadata({ expression: input("file"), field: "size" })
                        ),
                    ],
                },
                {
                    inputs: {
                        file: {
                            id: "secret",
                            source: { objectType: "Project", primaryKey: "a", property: "file" },
                        },
                    },
                }
            )
        )
    );
    expect(forged).toMatchObject({ _tag: "Failure", failure: { kind: "Forbidden" } });
    expect(calls).toEqual(
        ["a", "b", "c"].map((primaryKey) => [
            { objectType: "Project", primaryKey, property: "file" },
            { select: ["size"] },
        ])
    );
});

it("query aliases preserve the source property of attachment and encrypted handles", async () => {
    const definition: OntologyIR = {
        ...ir,
        context: undefined,
        objectTypes: [
            {
                ...ir.objectTypes[0]!,
                properties: [
                    p("id"),
                    p("file", IRType.attachment({})),
                    p("secret", IRType.encrypted({ type: IRType.string({}) })),
                ],
            },
        ],
    };
    const backend = makeOntologyBackend({
        ir: definition,
        name: "handles",
        sourceId: "handles",
        supportsIdempotency: false,
        execute: objectExecutor(() =>
            Effect.succeed({
                complete: true,
                rows: [
                    {
                        key: "a",
                        value: {
                            id: "a",
                            file: { id: "file" },
                            secret: { ciphertext: "encrypted" },
                        },
                    },
                ],
            })
        ),
        applyAction: () => Effect.die("unused"),
        executeFunction: () => Effect.die("unused"),
    });
    const result = await Effect.runPromise(
        queryData(backend, {
            select: [
                sub("projects", {
                    from: { source: { objectType: "Project" }, binding: "project" },
                    select: [
                        selectField("download", field("project", "file")),
                        selectField("value", field("project", "secret")),
                    ],
                }),
            ],
        })
    );
    expect(result.projects).toEqual([
        {
            download: { id: "file", source: { objectType: "Project", primaryKey: "a", property: "file" } },
            value: {
                ciphertext: "encrypted",
                source: { objectType: "Project", primaryKey: "a", property: "secret" },
            },
        },
    ]);
});

it("owned hierarchical queries share one read transaction, and provider-native queries bypass subset fallback", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                let snapshots = 0;
                const owned = yield* ownedFixture({
                    ir,
                    namespace: "native-query",
                    mutators: {},
                    tables: {
                        ...tables,
                        read: (body) => {
                            snapshots++;
                            return tables.read(body);
                        },
                    },
                });
                yield* owned.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.put("Project", projects[0]!);
                        yield* tx.put("Issue", {
                            id: "i",
                            projectId: "a",
                            title: "Issue",
                            rank: 1,
                            secret: "private",
                        });
                    })
                );
                snapshots = 0;
                const answer = yield* queryData(owned, {
                    select: [
                        sub("projects", {
                            from: { source: { objectType: "Project" }, binding: "p" },
                            select: [selectField("id", field("p", "id")), sub("issues", issueQuery())],
                        }),
                    ],
                });
                expect(answer).toEqual({ projects: [{ id: "a", issues: [{ id: "i", title: "Issue" }] }] });
                expect(snapshots).toBe(1);
                const native = makeOntologyBackend({
                    ...owned,
                    ir,
                    execute: () => Effect.succeed({ data: { native: true } }),
                });
                expect(yield* queryData(native, document())).toEqual({ native: true });
            })
        )
    );
});

it("invalid policy configuration is a typed failure, not an Effect defect", async () => {
    const { source } = reader({});
    const result = await Effect.runPromise(policyView(source, {}).pipe(Effect.result));
    expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "BackendError", kind: "InvalidConfiguration" },
    });
});

it("related policy grants authorize only linked rows and selected properties", async () => {
    const definition: OntologyIR = {
        ...ir,
        policy: {
            objects: {
                select: [
                    sub("projects", {
                        from: { source: { objectType: "Project" }, binding: "p" },
                        where: contains(field("p", "admins"), user()),
                        select: [sub("issues", { ...issueQuery(), page: undefined })],
                    }),
                ],
            },
        },
    };
    const { source } = reader(
        {
            Project: projects,
            Issue: [
                { id: "allowed", projectId: "a", title: "Visible", rank: 1, secret: "private" },
                { id: "denied", projectId: "b", title: "Hidden", rank: 2, secret: "private" },
            ],
        },
        definition
    );
    const view = await Effect.runPromise(policyView(source, { user: "user" }));
    expect(await Effect.runPromise(view.tx.get("Issue", "allowed"))).toEqual({
        id: "allowed",
        title: "Visible",
    });
    expect(await Effect.runPromise(view.tx.get("Issue", "denied"))).toBeUndefined();
});

describe("finite hierarchical queries", () => {
    it("follows foreign keys with nullable/dangling targets and inherits named sources", async () => {
        const remote = reader({
            Project: projects,
            Issue: [
                { id: "one", projectId: "a" },
                { id: "null", projectId: null },
                { id: "dangling", projectId: "missing" },
            ],
        });
        const query: QueryDocument = {
            select: [
                sub("issues", {
                    from: { source: { ontology: "remote", objectType: "Issue" }, binding: "i" },
                    select: [
                        selectField("id", field("i", "id")),
                        sub(
                            "project",
                            {
                                from: { source: related(local("i"), "project"), binding: "p" },
                                select: [selectField("title", field("p", "title"))],
                            },
                            "one"
                        ),
                    ],
                }),
            ],
        };
        const result = await Effect.runPromise(
            executeQuery(query, { reader: reader({}).source, sources: { remote: remote.source } })
        );
        expect(result.value).toEqual({
            issues: [
                { id: "dangling", project: undefined },
                { id: "null", project: undefined },
                { id: "one", project: { title: "A" } },
            ],
        });
        expect(remote.calls.filter((call) => call.objectType === "Project")).toHaveLength(1);
    });
    it.each([false, true])("batches child equality correlations (reversed: %s)", async (reversed) => {
        const parentRows = Array.from({ length: 12 }, (_, i) => ({
            id: `p${i}`,
            title: `P${i}`,
            admins: [],
        }));
        const issues = parentRows.flatMap((project, i) => [
            { id: `i${i}`, projectId: project.id, title: `Issue ${i}`, rank: i },
            { id: `excluded${i}`, projectId: project.id, title: "Excluded", rank: -1 },
        ]);
        const child = {
            ...issueQuery(),
            from: { source: { objectType: "Issue" }, binding: "i" },
            page: undefined,
            where: and(
                reversed
                    ? eq(field("p", "id"), field("i", "projectId"))
                    : eq(field("i", "projectId"), field("p", "id")),
                gt(field("i", "rank"), literal(-1))
            ),
        };
        const query: QueryDocument = {
            select: [
                sub("projects", {
                    from: { source: { objectType: "Project" }, binding: "p" },
                    select: [selectField("id", field("p", "id")), sub("issues", child)],
                }),
            ],
        };
        const planned = reader({ Project: parentRows, Issue: issues });
        const reference = reader({ Project: parentRows, Issue: issues });
        const result = await Effect.runPromise(executeQuery(query, { reader: planned.source }));
        expect(result.value).toEqual(
            (
                await Effect.runPromise(
                    executeQuery(query, { reader: reference.source, strategy: "reference" })
                )
            ).value
        );
        const calls = planned.calls.filter((call) => call.objectType === "Issue");
        expect(calls).toHaveLength(1);
        expect(calls[0]?.query).toMatchObject({
            where: {
                kind: "and",
                value: {
                    expressions: expect.arrayContaining([
                        {
                            kind: "in",
                            value: {
                                left: fieldExpression(scanField("projectId")),
                                right: {
                                    kind: "literal",
                                    value: { value: expect.arrayContaining(parentRows.map((row) => row.id)) },
                                },
                            },
                        },
                    ]),
                },
            },
        });
        expect(reference.calls.filter((call) => call.objectType === "Issue")).toHaveLength(12);
    });
    it("bounds child IN lists and skips empty parent results", async () => {
        const query: QueryDocument = {
            select: [
                sub("projects", {
                    from: { source: { objectType: "Project" }, binding: "p" },
                    select: [sub("issues", { ...issueQuery(), page: undefined })],
                }),
            ],
        };
        const parents = Array.from({ length: 600 }, (_, i) => ({ id: `p${i}`, title: "", admins: [] }));
        const { source, calls } = reader({ Project: parents, Issue: [] });
        await Effect.runPromise(executeQuery(query, { reader: source }));
        const children = calls.filter((call) => call.objectType === "Issue");
        expect(children).toHaveLength(3);
        expect(children.map((call) => call.query?.where)).toMatchObject([
            { kind: "and", value: { expressions: [{ kind: "in" }] } },
            { kind: "and", value: { expressions: [{ kind: "in" }] } },
            { kind: "and", value: { expressions: [{ kind: "in" }] } },
        ]);
        expect(
            children.map((call) =>
                call.query?.where?.kind === "and" && call.query.where.value.expressions[0]?.kind === "in"
                    ? inValues(call.query.where.value.expressions[0]).length
                    : -1
            )
        ).toEqual([256, 256, 88]);
        const empty = reader({ Project: [], Issue: [] });
        expect((await Effect.runPromise(executeQuery(query, { reader: empty.source }))).value).toEqual({
            projects: [],
        });
        expect(empty.calls.map((call) => call.objectType)).toEqual(["Project"]);
    });
    it.live.prop(
        "matches a domain oracle with duplicate correlation keys and missing children",
        [
            Schema.Array(
                Schema.Struct({
                    project: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
                    rank: Schema.Int.check(Schema.isBetween({ minimum: -3, maximum: 3 })),
                })
            ).check(Schema.isMaxLength(35)),
        ],
        ([data]) =>
            Effect.gen(function* () {
                const parents = Array.from({ length: 6 }, (_, i) => ({
                    id: `p${i}`,
                    title: `group${i % 3}`,
                    admins: [],
                }));
                const issues = data.map((row, i) => ({
                    id: `i${String(i).padStart(2, "0")}`,
                    projectId: `group${row.project}`,
                    title: `Issue ${i}`,
                    rank: row.rank,
                }));
                const query: QueryDocument = {
                    select: [
                        sub("projects", {
                            from: { source: { objectType: "Project" }, binding: "p" },
                            select: [
                                selectField("id", field("p", "id")),
                                sub("issues", {
                                    ...issueQuery(),
                                    from: { source: { objectType: "Issue" }, binding: "i" },
                                    page: undefined,
                                    where: and(
                                        eq(field("i", "projectId"), field("p", "title")),
                                        gt(field("i", "rank"), literal(0))
                                    ),
                                }),
                            ],
                        }),
                    ],
                };
                const expected = {
                    projects: parents.map((parent) => ({
                        id: parent.id,
                        issues: issues
                            .filter((issue) => issue.projectId === parent.title && issue.rank > 0)
                            .sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id))
                            .map(({ id, title }) => ({ id, title })),
                    })),
                };
                for (const strategy of ["planned", "reference"] as const) {
                    const { source } = reader({ Project: parents, Issue: issues });
                    expect((yield* executeQuery(query, { reader: source, strategy })).value).toEqual(
                        expected
                    );
                }
            }),
        { arbitrary: { runs: 60 } }
    );
    it("keeps per-parent top-K queries on the ordinary path", async () => {
        const parents = Array.from({ length: 3 }, (_, i) => ({ id: `p${i}`, title: "", admins: [] }));
        const issues = parents.flatMap((parent, p) =>
            Array.from({ length: 4 }, (_, i) => ({
                id: `i${p}-${i}`,
                title: `Issue ${i}`,
                projectId: parent.id,
                rank: i,
            }))
        );
        const query: QueryDocument = {
            select: [
                sub("projects", {
                    from: { source: { objectType: "Project" }, binding: "p" },
                    select: [sub("issues", { ...issueQuery(), page: { limit: 1 } })],
                }),
            ],
        };
        const { source, calls } = reader({ Project: parents, Issue: issues });
        expect((await Effect.runPromise(executeQuery(query, { reader: source }))).value).toEqual({
            projects: parents.map((_, p) => ({ issues: [{ id: `i${p}-3`, title: "Issue 3" }] })),
        });
        expect(calls.filter((call) => call.objectType === "Issue")).toHaveLength(3);
    });
    it("does not batch residual filters that depend on another parent property", async () => {
        const parents = [
            { id: "a", title: "A", admins: [] },
            { id: "b", title: "B", admins: [] },
        ];
        const query: QueryDocument = {
            select: [
                sub("projects", {
                    from: { source: { objectType: "Project" }, binding: "p" },
                    select: [
                        sub("issues", {
                            ...issueQuery(),
                            page: undefined,
                            where: and(
                                eq(field("i", "projectId"), field("p", "id")),
                                eq(field("i", "title"), field("p", "title"))
                            ),
                        }),
                    ],
                }),
            ],
        };
        const { source, calls } = reader({
            Project: parents,
            Issue: [
                { id: "a1", title: "A", projectId: "a", rank: 1 },
                { id: "a2", title: "B", projectId: "a", rank: 2 },
                { id: "b1", title: "B", projectId: "b", rank: 1 },
            ],
        });
        expect((await Effect.runPromise(executeQuery(query, { reader: source }))).value).toEqual({
            projects: [{ issues: [{ id: "a1", title: "A" }] }, { issues: [{ id: "b1", title: "B" }] }],
        });
        expect(calls.filter((call) => call.objectType === "Issue")).toHaveLength(2);
    });
    it("uses the same explicit null ordering for residual cursor filtering and source pagination", async () => {
        const definition = structuredClone(ir);
        definition.objectTypes
            .find((t) => t.name === "Issue")!
            .properties.find((p) => p.name === "rank")!.type = IRType.optional({ type: IRType.integer({}) });
        const rows = [
            { id: "a", rank: undefined },
            { id: "b", rank: -1 },
            { id: "c", rank: 1 },
        ];
        for (const direction of ["asc", "desc"] as const)
            for (const nulls of ["first", "last"] as const) {
                const document: QueryDocument = {
                    select: [
                        sub("items", {
                            from: { source: { objectType: "Issue" }, binding: "i" },
                            orderBy: [{ expression: field("i", "rank"), direction, nulls }],
                            page: { after: { values: [undefined], key: "a" } },
                            select: [selectField("id", field("i", "id"))],
                        }),
                    ],
                };
                const results = [];
                for (const strategy of ["planned", "reference"] as const) {
                    const { source } = reader({ Issue: rows }, definition);
                    results.push(
                        (await Effect.runPromise(executeQuery(document, { reader: source, strategy }))).value
                    );
                }
                expect(results[0]).toEqual(results[1]);
                expect(results[0]).toEqual({
                    items:
                        nulls === "last"
                            ? []
                            : (direction === "asc" ? ["b", "c"] : ["c", "b"]).map((id) => ({ id })),
                });
            }
    });
    it.live.prop(
        "matches an independent domain oracle for planned and reference strategies",
        [
            Schema.Array(
                Schema.Struct({
                    project: Schema.Boolean,
                    rank: Schema.Int.check(Schema.isBetween({ minimum: -5, maximum: 5 })),
                })
            ).check(Schema.isMaxLength(20)),
        ],
        ([rows]) =>
            Effect.gen(function* () {
                const issues = rows.map((r, n) => ({
                    id: `i${String(n).padStart(2, "0")}`,
                    title: `Issue ${n}`,
                    projectId: r.project ? "a" : "b",
                    rank: r.rank,
                    secret: "hidden",
                }));
                const expected = {
                    projects: [
                        {
                            id: "a",
                            issues: issues
                                .filter((i) => i.projectId === "a")
                                .sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id))
                                .slice(0, 2)
                                .map(({ id, title }) => ({ id, title })),
                            hasIssues: issues.some((i) => i.projectId === "a"),
                        },
                    ],
                };
                for (const strategy of ["planned", "reference"] as const) {
                    const { source } = reader({ Project: projects, Issue: issues });
                    const result = yield* executeQuery(document(), {
                        reader: source,
                        context: { user: "user" },
                        strategy,
                    });
                    expect(result.value).toEqual(expected);
                }
            }),
        { arbitrary: { runs: 60 } }
    );
    it("keeps an existential action check uncertain until its draft parameter is known", async () => {
        const definition = structuredClone(ir);
        definition.actionTypes = [{ name: "edit", displayName: "Edit", parameters: [p("project")] }];
        definition.policy = {
            objects: { select: [] },
            actions: [
                {
                    actionType: "edit",
                    check: exists({
                        from: { source: { objectType: "Project" }, binding: "p" },
                        where: eq(field("p", "id"), input("project")),
                        select: [],
                    }),
                },
            ],
        };
        const { source } = reader({ Project: projects }, definition);
        const check = (parameters: Record<string, unknown>, known: string[]) =>
            Effect.runPromise(
                authorizeAction(source, { user: "user" }, "edit", parameters, new Set(known))
            ).then((result) => result.check);
        expect(await check({}, [])).toEqual({ certain: false });
        expect(await check({ project: "a" }, ["project"])).toEqual({ certain: true, value: true });
        expect(await check({ project: "missing" }, ["project"])).toEqual({ certain: true, value: false });
    });
    it("proves EXISTS from known matches without treating missing input as a denial", async () => {
        const query = {
            from: { source: { objectType: "Project" }, binding: "p" },
            where: or(eq(field("p", "id"), literal("a")), eq(field("p", "id"), input("project"))),
            select: [],
        };
        for (const strategy of ["planned", "reference"] as const) {
            const { source } = reader({ Project: projects });
            const executor = queryExecutor({ reader: source, knownInputs: new Set(), strategy });
            expect(await Effect.runPromise(executor.evaluate(exists(query)))).toEqual({
                certain: true,
                value: true,
            });
            expect(
                await Effect.runPromise(executor.evaluate(exists({ ...query, page: { offset: 1 } })))
            ).toEqual({ certain: false });
            expect(
                await Effect.runPromise(executor.evaluate(exists({ ...query, page: { limit: 0 } })))
            ).toEqual({ certain: true, value: false });
            const empty = queryExecutor({
                reader: reader({ Project: [] }).source,
                knownInputs: new Set(),
                strategy,
            });
            expect(await Effect.runPromise(empty.evaluate(exists(query)))).toEqual({
                certain: true,
                value: false,
            });
            const strict = await Effect.runPromise(
                Effect.result(
                    executor.run({
                        inputs: [p("project")],
                        select: [sub("projects", query)],
                    })
                )
            );
            expect(strict).toMatchObject({ _tag: "Failure", failure: { kind: "Forbidden" } });
        }
    });
    it.live.prop(
        "never proves an existential draft check contradicted by a completed input",
        [
            Schema.Array(Schema.Boolean).check(Schema.isMaxLength(12)),
            Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 14 })),
            Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
        ],
        ([known, offset, limit]) =>
            Effect.gen(function* () {
                const data = known.map((match, i) => ({
                    id: `p${i}`,
                    title: match ? "known" : "other",
                    admins: [],
                }));
                const query = {
                    from: { source: { objectType: "Project" }, binding: "p" },
                    where: or(
                        eq(field("p", "title"), literal("known")),
                        eq(field("p", "id"), input("project"))
                    ),
                    page: { offset, limit },
                    select: [],
                };
                const completions = ["missing", ...data.map((r) => r.id)].map(
                    (project) =>
                        limit > 0 &&
                        data.filter((r) => r.title === "known" || r.id === project).length > offset
                );
                for (const strategy of ["planned", "reference"] as const) {
                    const result = yield* queryExecutor({
                        reader: reader({ Project: data }).source,
                        knownInputs: new Set(),
                        strategy,
                    }).evaluate(exists(query));
                    if (result.certain)
                        expect(completions.every((value) => value === result.value)).toBe(true);
                    if (limit > 0 && known.filter(Boolean).length > offset)
                        expect(result).toEqual({ certain: true, value: true });
                }
            }),
        { arbitrary: { runs: 100 } }
    );
    it("keeps structural equality out of scalar storage predicates", async () => {
        for (const strategy of ["planned", "reference"] as const) {
            const { source, calls } = reader({ Project: projects });
            const result = await Effect.runPromise(
                executeQuery(
                    {
                        select: [
                            sub("projects", {
                                from: { source: { objectType: "Project" }, binding: "p" },
                                where: eq(field("p", "admins"), field("p", "admins")),
                                page: { limit: 1 },
                                select: [selectField("id", field("p", "id"))],
                            }),
                        ],
                    },
                    { reader: source, strategy }
                )
            );
            expect(result.value).toEqual({ projects: [{ id: "a" }] });
            expect(calls[0]?.query?.where).toBeUndefined();
            expect(calls[0]?.query?.limit).toBeUndefined();
        }
    });
    it("pushes correlations/windows and does not choose ELSE for unknown conditions", async () => {
        const { source, calls } = reader({ Project: projects, Issue: [] });
        await Effect.runPromise(executeQuery(document(), { reader: source, context: { user: "user" } }));
        expect(calls.some((c) => c.objectType === "Issue" && c.query?.where && c.query.limit === 2)).toBe(
            true
        );
        const executor = queryExecutor({ reader: source, knownInputs: new Set() });
        expect(
            await Effect.runPromise(
                executor.evaluate(
                    caseExpression({
                        branches: [
                            {
                                condition: IRExpression.inputReference({ name: "missing" }),
                                result: literal("then"),
                            },
                        ],
                        else: literal("else"),
                    })
                )
            )
        ).toEqual({ certain: false });
    });
    it("projects policy cells and preserves top-K grants when a caller narrows the request", async () => {
        const definition = structuredClone(ir);
        definition.policy = {
            objects: {
                select: [
                    sub("issues", {
                        from: { source: { objectType: "Issue" }, binding: "i" },
                        orderBy: [{ expression: field("i", "rank"), direction: "desc" }],
                        page: { limit: 1 },
                        select: [
                            selectField("id", field("i", "id")),
                            selectField("title", field("i", "title")),
                            selectCase({
                                branches: [
                                    {
                                        condition: eq(user(), literal("admin")),
                                        select: [selectField("secret", field("i", "secret"))],
                                    },
                                ],
                            }),
                        ],
                    }),
                ],
            },
        };
        const { source } = reader(
            {
                Issue: [
                    { id: "first", title: "First", rank: 2, projectId: "a", secret: "private" },
                    { id: "last", title: "Last", rank: 1, projectId: "a", secret: "private" },
                ],
            },
            definition
        );
        const view = await Effect.runPromise(policyView(source, { user: "user" }));
        const rows = await Effect.runPromise(view.tx.loadSubset("Issue"));
        expect(rows.map((r) => r.value)).toEqual([{ id: "first", title: "First" }]);
        expect(await Effect.runPromise(view.tx.get("Issue", "last"))).toBeUndefined();
    });
});

describe("policies and nested queries", () => {
    const grantShape = Schema.Literals(["link", "equality", "second", "limited", "conditional", "filtered"]);
    function grants(shape: typeof grantShape.Type) {
        const definition = structuredClone(ir);
        const issues =
            shape === "equality"
                ? {
                      from: { source: { objectType: "Issue" }, binding: "i" },
                      where: eq(field("i", "projectId"), field("p", "id")),
                  }
                : {
                      from: { source: related(local("p"), "issues"), binding: "i" },
                      where: shape === "filtered" ? gt(field("i", "rank"), literal(0)) : undefined,
                  };
        definition.policy = {
            objects: {
                select: [
                    sub("mine", {
                        from: { source: { objectType: "Project" }, binding: "p" },
                        where: contains(field("p", "admins"), user()),
                        select: [
                            selectField("id", field("p", "id")),
                            sub("linked", {
                                ...issues,
                                page: shape === "limited" ? { limit: 1 } : undefined,
                                select: [
                                    ...["id", "title", "projectId", "rank"].map((name) =>
                                        selectField(name, field("i", name))
                                    ),
                                    ...(shape === "conditional"
                                        ? [
                                              selectCase({
                                                  branches: [
                                                      {
                                                          condition: eq(field("i", "rank"), literal(1)),
                                                          select: [
                                                              selectField("secret", field("i", "secret")),
                                                          ],
                                                      },
                                                  ],
                                              }),
                                          ]
                                        : []),
                                ],
                            }),
                        ],
                    }),
                    ...(shape === "second"
                        ? [
                              sub("also", {
                                  from: { source: { objectType: "Project" }, binding: "extra" },
                                  where: eq(field("extra", "id"), literal("b")),
                                  select: [selectField("id", field("extra", "id"))],
                              }),
                          ]
                        : []),
                ],
            },
        };
        const visible = structuredClone(ir);
        visible.objectTypes[0]!.properties = [p("id")];
        if (shape !== "conditional") visible.objectTypes[1]!.properties.pop();
        return { definition, visible };
    }
    const request = (
        page?: QueryPage,
        floor?: number,
        secret = false,
        rootPage?: QueryPage
    ): QueryDocument => ({
        select: [
            sub("boards", {
                from: { source: { objectType: "Project" }, binding: "board" },
                orderBy: [{ expression: field("board", "id"), direction: "desc" }],
                page: rootPage,
                select: [
                    selectField("id", field("board", "id")),
                    sub("tasks", {
                        from: { source: related(local("board"), "issues"), binding: "task" },
                        where: floor === undefined ? undefined : gt(field("task", "rank"), literal(floor)),
                        orderBy: [{ expression: field("task", "rank"), direction: "desc" }],
                        page,
                        select: (secret ? ["id", "title", "secret"] : ["id", "title"]).map((name) =>
                            selectField(name, field("task", name))
                        ),
                    }),
                ],
            }),
        ],
    });
    const Project = [...projects, { id: "c", title: "C", admins: ["user"] }];
    const rank = Schema.Literals([0, 1, 2]);
    it.effect("a grouped scan proves every key before applying the window and hides private fields", () =>
        Effect.gen(function* () {
            const { definition, visible } = grants("link");
            const Issue = [
                { id: "0", projectId: "b", title: "hidden", rank: 9, secret: "internal" },
                { id: "1", projectId: "a", title: "first", rank: 1, secret: "internal" },
                { id: "2", projectId: "a", title: "second", rank: 2, secret: "internal" },
                { id: "3", projectId: "c", title: "third", rank: 3, secret: "internal" },
            ];
            const { source, calls } = reader({ Project, Issue }, definition);
            let grouped = 0;
            const view = yield* policyView(
                {
                    ...source,
                    loadGroupedSubset: (type, partition, query) => {
                        grouped++;
                        expect(type).toBe("Issue");
                        expect(partition).toEqual(scanField("projectId"));
                        return Effect.succeed(
                            Project.flatMap((parent) =>
                                evaluateQuery(
                                    Issue.filter((row) => row.projectId === parent.id).map((value) => ({
                                        key: value.id,
                                        value,
                                    })),
                                    query
                                )
                            )
                        );
                    },
                },
                { user: "user" }
            );
            const plan = view.forSnapshotQuery(visible)!;
            const result = yield* executeQuery(request({ limit: 1 }, 0), { reader: plan });
            expect(result.value).toEqual({
                boards: [
                    { id: "c", tasks: [{ id: "3", title: "third" }] },
                    { id: "a", tasks: [{ id: "2", title: "second" }] },
                ],
            });
            expect(calls.map((call) => call.objectType)).toEqual(["Project"]);
            expect(grouped).toBe(1);
            const key = scanField("projectId");
            const authorized = inArray(key, ["a", "c"]);
            const mixed = inArray(key, ["a", "b"]);
            // Windows through a proved edge still have to mask the raw row.
            const rows = yield* plan.loadGroupedSubset!("Issue", key, { where: authorized, limit: 1 });
            expect(rows?.map((row) => row.value)).toEqual(
                Issue.filter((row) => row.id === "1" || row.id === "3").map(
                    ({ id, title, projectId, rank }) => ({ id, title, projectId, rank })
                )
            );
            for (const where of [
                mixed,
                scanOr(authorized, mixed),
                inArray(key, ["a", null]),
                scanAnd(authorized, scanEq(scanField("secret"), "internal")),
            ])
                expect(yield* plan.loadGroupedSubset!("Issue", key, { where, limit: 1 })).toBeUndefined();
            // Row 0 is private. If we take the first row and *then* authorize,
            // it crowds the allowed row out of this independent root.
            const direct = yield* plan.loadSubset("Issue", {
                where: mixed,
                limit: 1,
                orderBy: [{ field: scanField("id"), direction: "asc" }],
            });
            expect(direct.map((row) => row.key)).toEqual(["1"]);
            const fresh = view.forSnapshotQuery(visible)!;
            expect(
                yield* fresh.loadGroupedSubset!("Issue", key, { where: authorized, limit: 1 })
            ).toBeUndefined();
            expect(grouped).toBe(2);
        })
    );
    it.effect.prop(
        "matches a separately materialized policy followed by a reference query",
        [
            grantShape,
            Schema.Array(
                Schema.Struct({ projectId: Schema.Literals(["a", "b", "c", "missing"]), rank })
            ).check(Schema.isMaxLength(24)),
            Schema.optional(rank),
            Schema.optional(rank),
            Schema.optional(rank),
            Schema.optional(Schema.Struct({ limit: rank, offset: rank })),
            Schema.optional(Schema.Struct({ rank, key: Schema.Literals(["0", "10", "2"]) })),
        ],
        ([shape, values, limit, offset, floor, rootPage, after]) =>
            Effect.gen(function* () {
                const { definition, visible } = grants(shape);
                const data = {
                    Project,
                    Issue: values.map((row, index) => ({
                        ...row,
                        id: String(index),
                        title: "Task " + index,
                        secret: "internal",
                    })),
                };
                const context = { user: "user" };
                const page = limit === undefined ? undefined : { limit, offset };
                const query = request(page, floor, shape === "conditional", rootPage);
                // An issues-only client has no authorized parent keys yet.
                // Count the page over matching children, even on a tied cursor.
                query.select.unshift(
                    sub("standalone", {
                        from: { source: { objectType: "Issue" }, binding: "one" },
                        where:
                            floor === undefined
                                ? undefined
                                : eq(field("one", "title"), literal("Task " + floor)),
                        page: after ? { limit, after: { values: [after.rank], key: after.key } } : page,
                        orderBy: [{ expression: field("one", "rank"), direction: "desc" }],
                        select: [selectField("id", field("one", "id"))],
                    })
                );
                // The oracle shares no permission rewrite, parent keys, batching or
                // pagination pushdown. Materialize all grants before the app query.
                const full = yield* executeQuery(definition.policy!.objects, {
                    reader: reader(data, definition).source,
                    context,
                    mode: "entity",
                    strategy: "reference",
                });
                const allowed: Record<string, Record<string, unknown>[]> = {};
                for (const entity of full.entities)
                    (allowed[entity.objectType] ??= []).push(
                        Object.fromEntries(
                            Object.entries(entity.value).filter(([key]) => entity.properties.has(key))
                        )
                    );
                const expected = yield* executeQuery(query, {
                    reader: reader(allowed, visible).source,
                    strategy: "reference",
                    canReadProperty: (entity, name) => Object.hasOwn(entity.value, name),
                });
                const { source } = reader(data, definition);
                const view = yield* policyView(source, context);
                const plan = view.forSnapshotQuery(visible);
                const result = yield* executeQuery(query, {
                    reader: plan ?? { ...view.reader, ir: visible },
                    canReadProperty: plan ? undefined : view.canReadProperty,
                });
                expect(result.value).toEqual(expected.value);
                expect(!!plan).toBe(shape === "link" || shape === "equality");
            }),
        // Each of 1,000 cases materializes the grants and executes two query
        // plans. Keep the full corpus on shared runners under load.
        { arbitrary: { runs: 1000, seed: "policy-linked-queries-v1" }, timeout: 30_000 }
    );
});

it("Query IR aliases retain attachment/encrypted provenance without selecting the primary key", async () => {
    const definition = structuredClone(ir);
    definition.objectTypes
        .find((type) => type.name === "Issue")!
        .properties.push(p("file", IRType.attachment({})), p("encrypted", IRType.encrypted({ type: text })));
    definition.policy = {
        objects: {
            select: [
                sub("issues", {
                    from: { source: { objectType: "Issue" }, binding: "i" },
                    select: ["id", "file", "encrypted"].map((name) => selectField(name, field("i", name))),
                }),
            ],
        },
    };
    const value = {
        id: "issue",
        file: { id: "bytes" },
        encrypted: { ciphertext: "opaque" },
        secret: "hidden",
    };
    const { source } = reader({ Issue: [value] }, definition);
    const view = await Effect.runPromise(policyView(source, { user: "user" }));
    const document: QueryDocument = {
        select: [
            sub("issues", {
                from: { source: { objectType: "Issue" }, binding: "i" },
                select: [
                    selectField("download", field("i", "file")),
                    selectField("secured", field("i", "encrypted")),
                ],
            }),
        ],
    };
    const result = await Effect.runPromise(
        executeQuery(document, { reader: view.reader, canReadProperty: view.canReadProperty })
    );
    expect(result.value).toEqual({
        issues: [
            {
                download: {
                    id: "bytes",
                    source: { objectType: "Issue", primaryKey: "issue", property: "file" },
                },
                secured: {
                    ciphertext: "opaque",
                    source: { objectType: "Issue", primaryKey: "issue", property: "encrypted" },
                },
            },
        ],
    });
    expect(value).toEqual({
        id: "issue",
        file: { id: "bytes" },
        encrypted: { ciphertext: "opaque" },
        secret: "hidden",
    });
    const forbidden: QueryDocument = {
        select: [
            sub("issues", {
                from: { source: { objectType: "Issue" }, binding: "i" },
                select: [selectField("leak", field("i", "secret"))],
            }),
        ],
    };
    expect(
        (
            await Effect.runPromise(
                executeQuery(forbidden, { reader: view.reader, canReadProperty: view.canReadProperty })
            )
        ).value
    ).toEqual({ issues: [{}] });
    const probe: QueryDocument = {
        select: [
            sub("issues", {
                from: { source: { objectType: "Issue" }, binding: "i" },
                where: eq(field("i", "secret"), literal("hidden")),
                select: [selectField("id", field("i", "id"))],
            }),
        ],
    };
    expect(
        await Effect.runPromise(
            executeQuery(probe, { reader: view.reader, canReadProperty: view.canReadProperty }).pipe(
                Effect.result
            )
        )
    ).toMatchObject({ _tag: "Failure", failure: { kind: "Forbidden" } });
});

describe("filtering an ordered window through a link", () => {
    const project = (where?: Expression, flip?: boolean) =>
        exists(
            { from: { source: related(local("i"), "project"), binding: "p" }, where, select: [] },
            { flip }
        );
    const matching = project(eq(field("p", "title"), literal("West")));
    const issues = (where = matching, page?: QueryPage): QueryDocument => ({
        select: [
            sub("issues", {
                from: { source: { objectType: "Issue" }, binding: "i" },
                where,
                page,
                orderBy: [{ expression: field("i", "rank"), direction: "desc" }],
                select: [selectField("id", field("i", "id"))],
            }),
        ],
    });
    /** Projects that have an issue passing `where`, through the inverse of the same link. */
    const projectsWith = (where?: Expression, flip?: boolean, page?: QueryPage): QueryDocument => ({
        select: [
            sub("projects", {
                from: { source: { objectType: "Project" }, binding: "p" },
                where: exists(
                    { from: { source: related(local("p"), "issues"), binding: "i" }, where, select: [] },
                    { flip }
                ),
                page,
                orderBy: [{ expression: field("p", "id") }],
                select: [selectField("id", field("p", "id"))],
            }),
        ],
    });
    const directory = Array.from({ length: 2048 }, (_, n) => ({
        id: String(n),
        title: n === 3 ? "East" : "West",
        admins: [],
    }));
    const issue = (n: number, projectId: string, rank = n) => ({
        id: String(n).padStart(4, "0"),
        projectId,
        rank,
        title: "Open",
        secret: "",
    });
    const ids = (value: unknown) => (value as { issues: { id: string }[] }).issues.map((row) => row.id);
    /** Each read as its type and limit. The first `together` reads run at once, so they are sorted. */
    const reads = (calls: readonly { objectType: string; query?: Scan }[], together = 0) => {
        const all = calls.map(({ objectType, query }) => `${objectType} ${query?.limit ?? "all"}`);
        return [...all.slice(0, together).sort(), ...all.slice(together)];
    };
    /** A plan that should never group the roots' foreign keys. */
    const ungrouped = { referenceKeys: () => Effect.die("The plan grouped references.") };

    it.effect("a small estimate avoids the opposite probe but stale estimates cannot remove rows", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory.slice(0, 5),
                Issue: [issue(1, "2"), issue(2, "3")],
            });
            const backend = makeOntologyBackend({
                ir,
                name: "estimates",
                sourceId: "estimates",
                action: () => undefined,
                executeFunction: () => Effect.die("unused"),
                estimateRows: (doc) =>
                    objectRead(doc)?.subset.from.source.objectType === "Project" ? 0 : 1000,
                execute: objectExecutor((request) =>
                    compileObjectSubset(ir, request).pipe(
                        Effect.flatMap((s) => source.loadSubset(s.objectType, s.query)),
                        Effect.map((rows) => ({ complete: true, rows }))
                    )
                ),
            });
            expect(ids(yield* queryData(backend, issues(matching, { limit: 5 })))).toEqual(["0001"]);
            expect(reads(calls)).toEqual(["Project 17", "Issue 5"]);
        })
    );

    it.effect("index and previous probe hints save a read without freezing the result", () =>
        Effect.gen(function* () {
            for (const indexed of [false, true]) {
                const data = {
                    Project: directory.slice(2, 4),
                    Issue: Array.from({ length: 50 }, (_, n) => issue(n, String(n))),
                };
                const { source, calls } = reader(data);
                const backend = makeOntologyBackend({
                    ir,
                    name: "feedback",
                    sourceId: "feedback",
                    action: () => undefined,
                    executeFunction: () => Effect.die("unused"),
                    indexes: (type) =>
                        indexed && type === "Project"
                            ? [{ name: "title", field: scanField("title"), unique: true }]
                            : [],
                    execute: objectExecutor((request) =>
                        compileObjectSubset(ir, request).pipe(
                            Effect.flatMap((s) => source.loadSubset(s.objectType, s.query)),
                            Effect.map((rows) => ({ complete: true, rows }))
                        )
                    ),
                });
                const run = () => queryData(backend, issues(matching, { limit: 1 }));
                expect(ids(yield* run())).toEqual(["0002"]);
                expect(calls.length).toBe(indexed ? 2 : 3);
                calls.length = 0;
                expect(ids(yield* run())).toEqual(["0002"]);
                expect(reads(calls)).toEqual(["Project 17", "Issue 1"]);
                // A stale count (or an outdated index catalogue) can never
                // truncate the query to the rows that fit the small probe.
                data.Project = directory;
                expect(ids(yield* run())).toEqual(["0049"]);
            }
        })
    );

    it.effect("a selected parent restricts the root and still has to exist and match", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory,
                Issue: [issue(1, "2"), issue(2, "3"), issue(3, "hidden")],
            });
            const query = (id: string) =>
                issues(and(eq(field("i", "projectId"), literal(id)), matching), { limit: 5 });
            for (const id of ["hidden", "3", "2"]) {
                const answer = yield* executeQuery(query(id), { reader: source });
                expect(answer.value).toEqual({ issues: id === "2" ? [{ id: "0001" }] : [] });
            }
            expect(calls.map(({ objectType, query }) => [objectType, query?.limit])).toEqual([
                ["Project", 1],
                ["Project", 1],
                ["Project", 1],
                ["Issue", 5],
            ]);
            calls.length = 0;
            const answer = yield* executeQuery(issues(project(eq(field("p", "id"), literal("2")))), {
                reader: source,
            });
            expect(answer.value).toEqual({ issues: [{ id: "0001" }] });
            expect(calls[1]?.query?.where).toMatchObject({
                kind: "eq",
                value: { left: { value: { path: ["projectId"] } }, right: literal("2") },
            });
        })
    );

    it.effect("reads a selective root first and checks only the parents it references", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory,
                Issue: Array.from({ length: 600 }, (_, n) => ({
                    ...issue(n, String(n % 7)),
                    title: [50, 52, 54].includes(n) ? "Rare" : "Open",
                })),
            });
            const rare = and(eq(field("i", "title"), literal("Rare")), matching);
            const answer = yield* executeQuery(issues(rare, { limit: 10 }), {
                reader: { ...source, ...ungrouped },
            });
            // Issue 52 belongs to the one project outside the region.
            expect(ids(answer.value)).toEqual(["0054", "0050"]);
            // Both probes run at once. The root fits its probe, so only the two parents it
            // references and the project probe did not already prove are checked.
            expect(reads(calls, 2)).toEqual(["Issue 17", "Project 17", "Project 2"]);
            calls.length = 0;
            // A filter on the issue's own primary key bounds the roots, so no project is probed.
            const one = yield* executeQuery(
                issues(and(eq(field("i", "id"), literal("0054")), matching), { limit: 10 }),
                { reader: { ...source, ...ungrouped } }
            );
            expect(ids(one.value)).toEqual(["0054"]);
            expect(reads(calls)).toEqual(["Issue 17", "Project 1"]);
        })
    );

    it.effect("reads a selective parent filter first and narrows one ordered read of the roots", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory.map((p) => (p.id === "806" ? { ...p, title: "Rare" } : p)),
                Issue: Array.from({ length: 600 }, (_, n) => issue(n, n < 2 ? "806" : String(n))),
            });
            const rare = project(eq(field("p", "title"), literal("Rare")));
            const answer = yield* executeQuery(issues(rare, { limit: 2 }), {
                reader: { ...source, ...ungrouped },
            });
            expect(ids(answer.value)).toEqual(["0001", "0000"]);
            expect(reads(calls, 2)).toEqual(["Issue 17", "Project 17", "Issue 2"]);
            expect(calls.at(-1)?.query).toMatchObject({
                orderBy: [{ direction: "desc" }],
                where: { kind: "eq", value: { right: literal("806") } },
            });
        })
    );

    it.effect("answers from the probes alone when both sides fit them", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory.map((p) => (p.id === "806" ? { ...p, title: "Rare" } : p)),
                Issue: Array.from({ length: 5 }, (_, n) => issue(n, n % 2 ? "806" : String(n))),
            });
            const rare = project(eq(field("p", "title"), literal("Rare")));
            const answer = yield* executeQuery(issues(rare, { limit: 10 }), { reader: source });
            expect(ids(answer.value)).toEqual(["0003", "0001"]);
            expect(reads(calls, 2)).toEqual(["Issue 17", "Project 17"]);
        })
    );

    it.effect("fills a window of densely matching broad inputs from the first page of roots", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory,
                Issue: Array.from({ length: 600 }, (_, n) => issue(n, String(n))),
            });
            const answer = yield* executeQuery(issues(matching, { limit: 5 }), {
                reader: { ...source, ...ungrouped },
            });
            expect(ids(answer.value)).toEqual(["0599", "0598", "0597", "0596", "0595"]);
            // Neither the grouping hint nor a larger project probe: one page check fills it.
            expect(reads(calls, 2)).toEqual(["Issue 17", "Project 17", "Project 17"]);
        })
    );

    it.effect("sizes later pages of roots by the density it measured", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory,
                // Every other issue belongs to the project outside the region.
                Issue: Array.from({ length: 600 }, (_, n) => issue(n, n % 2 ? String(n) : "3")),
            });
            const answer = yield* executeQuery(issues(matching, { limit: 20 }), {
                reader: { ...source, ...ungrouped },
            });
            expect(ids(answer.value)).toEqual(Array.from({ length: 20 }, (_, n) => `0${599 - 2 * n}`));
            const pages = calls.filter((c) => c.objectType === "Issue").map((c) => c.query?.limit);
            // About half match, so the second page asks for a little more than the rest it needs.
            expect(pages).toEqual([21, 22]);
            expect(calls.some((c) => c.objectType === "Project" && c.query?.limit === 257)).toBe(false);
        })
    );

    it.effect("re-plans when the data changes which side is selective", () =>
        Effect.gen(function* () {
            const data = {
                Project: directory.map((p) => ({ ...p, title: p.id === "806" ? "West" : "East" })),
                Issue: Array.from({ length: 600 }, (_, n) => issue(n, n < 3 ? "806" : String(n))),
            };
            const { source, calls } = reader(data);
            const run = () =>
                executeQuery(issues(matching, { limit: 2 }), { reader: { ...source, ...ungrouped } });
            expect(ids((yield* run()).value)).toEqual(["0002", "0001"]);
            // One project in the region: its key narrows the roots.
            expect(reads(calls, 2)).toEqual(["Issue 17", "Project 17", "Issue 2"]);
            calls.length = 0;
            data.Project = directory;
            expect(ids((yield* run()).value)).toEqual(["0599", "0598"]);
            // Nearly every project: the roots are read first.
            expect(reads(calls, 2)).toEqual(["Issue 17", "Project 17", "Project 17"]);
        })
    );

    it.effect("flips a sparse match by the keys the roots reference, without a full source read", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory,
                Issue: [
                    ...Array.from({ length: 40 }, (_, n) => issue(100 + n, "3")),
                    issue(1, "806"),
                    issue(2, "806"),
                ],
            });
            let grouped = 0;
            let truncated = false;
            const backend = makeOntologyBackend({
                ir,
                name: "example",
                sourceId: "example",
                supportsIdempotency: false,
                applyAction: () => Effect.die("unused"),
                executeFunction: () => Effect.die("unused"),

                execute: (document, settings) => {
                    const reduction = aggregateRead(document);
                    if (!reduction)
                        return objectExecutor((request) =>
                            compileObjectSubset(ir, request).pipe(
                                Effect.flatMap((subset) =>
                                    source.loadSubset(subset.objectType, subset.query)
                                ),
                                Effect.map((rows) => ({ rows, complete: true }))
                            )
                        )(document, settings);
                    const subset = reduction.query;
                    grouped++;
                    expect(subset).toMatchObject({
                        accuracy: "exact",
                        keys: [{ name: "key", expression: field("row", "projectId") }],
                    });
                    return Effect.succeed({
                        rows: [{ key: "3" }, { key: "806" }],
                        approximate: false,
                        truncated,
                    }).pipe(Effect.flatMap((result) => aggregateResult(reduction.query, result)));
                },
            });
            const answer = yield* queryData(backend, issues(matching, { limit: 1 }));
            expect(answer).toEqual({ issues: [{ id: "0002" }] });
            expect(grouped).toBe(1);
            // The first page of roots matches nothing, so the plan flips: a grouped hint, a check
            // for references outside it, the one parent it did not rule out, then the window.
            expect(reads(calls, 2)).toEqual([
                "Issue 17",
                "Project 17",
                "Project 1",
                "Issue 1",
                "Project 1",
                "Issue 1",
            ]);
            expect(calls.at(-1)?.query).toMatchObject({
                orderBy: [{ direction: "desc" }],
                where: { kind: "eq", value: { right: literal("806") } },
            });
            calls.length = 0;
            truncated = true;
            expect(yield* queryData(backend, issues(matching, { limit: 1 }))).toEqual(answer);
            // Without a usable hint, a larger probe fills up too, and the roots are paged.
            expect(reads(calls, 2)).toEqual([
                "Issue 17",
                "Project 17",
                "Project 1",
                "Project 257",
                "Issue 256",
                "Project 1",
            ]);
        })
    );

    it.effect("only reuses hints in their owner and never hides denied reads", () =>
        Effect.gen(function* () {
            let loads = 0;
            const read = () =>
                Effect.sync(() => {
                    loads++;
                    return { groups: [{ key: 0 }, { key: "0" }, {}, { key: null }] };
                });
            const hints = referenceKeyHints(read);
            expect(yield* hints.cached.referenceKeys!("Task", "projectId", 4)).toBeUndefined();
            expect(yield* hints.referenceKeys("Task", "projectId", 4)).toEqual([0, "0"]);
            expect(yield* hints.referenceKeys("Task", "projectId", 4)).toEqual([0, "0"]);
            expect(yield* hints.cached.referenceKeys!("Task", "projectId", 4)).toEqual([0, "0"]);
            expect(loads).toBe(1);
            expect(yield* referenceKeyHints(read).referenceKeys("Task", "projectId", 1)).toBeUndefined();
            expect(loads).toBe(2);
            const rejected = (kind: "Forbidden" | "NotImplemented") =>
                referenceKeyHints(() =>
                    Effect.fail(
                        new BackendError({ kind, operation: "query", message: "declined", retryable: false })
                    )
                ).referenceKeys("Task", "projectId", 4);
            expect(yield* rejected("NotImplemented")).toBeUndefined();
            expect(yield* Effect.result(rejected("Forbidden"))).toMatchObject({
                _tag: "Failure",
                failure: { kind: "Forbidden" },
            });
        })
    );

    it.effect("a slow grouping yields to a bounded parent read before any ordered scan", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory.slice(0, 80),
                Issue: [...Array.from({ length: 40 }, (_, n) => issue(100 + n, "3")), issue(1, "21")],
            });
            let cancelled = false;
            const hints = referenceKeyHints(() =>
                Effect.never.pipe(
                    Effect.onInterrupt(() =>
                        Effect.sync(() => {
                            cancelled = true;
                        })
                    )
                )
            );
            const pending = yield* Effect.forkChild(
                executeQuery(issues(matching, { limit: 1 }), { reader: { ...source, ...hints } })
            );
            yield* TestClock.adjust("13 seconds");
            const answer = yield* Fiber.join(pending);
            expect(cancelled).toBe(true);
            expect(answer.value).toEqual({ issues: [{ id: "0001" }] });
            expect(reads(calls, 2)).toEqual([
                "Issue 17",
                "Project 17",
                "Project 1",
                "Project 257",
                "Issue 1",
            ]);
            // The same observer should not wait another twelve seconds on each change.
            expect(yield* hints.referenceKeys("Issue", "projectId", 256)).toBeUndefined();
        })
    );

    it.effect("stale, empty, oversized or absent hints page past nonmatching roots and stop early", () =>
        Effect.gen(function* () {
            const data = {
                Project: directory,
                Issue: Array.from({ length: 800 }, (_, i) => issue(i, i < 270 ? "3" : "21", 1)),
            };
            for (const hint of [[], ["obsolete"], directory.map((p) => p.id), undefined]) {
                const { source, calls } = reader(data);
                const answer = yield* executeQuery(
                    issues(matching, { limit: 2, after: { values: [1], key: "0004" } }),
                    {
                        reader: { ...source, referenceKeys: () => Effect.succeed(hint) },
                    }
                );
                expect(answer.value).toEqual({ issues: [{ id: "0270" }, { id: "0271" }] });
                const pages = calls.filter(
                    (c) =>
                        c.objectType === "Issue" && c.query?.after?.key !== undefined && c.query.limit !== 1
                );
                expect(pages.map((p) => [p.query?.after?.key, p.query?.limit])).toEqual([
                    ["0004", 17],
                    ["0021", 256],
                ]);
                expect(calls.filter((c) => c.objectType === "Project").map((c) => c.query?.limit)).toEqual([
                    17, 1, 257, 1,
                ]);
            }
        })
    );

    it.effect("grows an outdated hint by one new reference without scanning", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory,
                Issue: [
                    ...Array.from({ length: 40 }, (_, n) => issue(100 + n, "3")),
                    issue(1, "2"),
                    issue(2, "2"),
                ],
            });
            const result = yield* executeQuery(issues(matching, { limit: 1 }), {
                reader: { ...source, referenceKeys: () => Effect.succeed(["3"]) },
            });
            expect(result.value).toEqual({ issues: [{ id: "0002" }] });
            // The probe page, a reference outside the hint, none outside the grown one, the window.
            expect(calls.filter((c) => c.objectType === "Issue").map((c) => c.query?.limit)).toEqual([
                17, 1, 1, 1,
            ]);
        })
    );

    it.effect("checks both filters of two conditions on one link", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory,
                Issue: [issue(1, "3"), issue(2, "2"), issue(3, "2")],
            });
            const explicit = exists({
                from: { source: { objectType: "Project" }, binding: "p" },
                where: and(
                    eq(field("i", "projectId"), field("p", "id")),
                    eq(field("p", "title"), literal("West"))
                ),
                select: [],
            });
            const result = yield* executeQuery(
                issues(and(explicit, project(eq(field("p", "id"), literal("2")))), { offset: 1, limit: 1 }),
                { reader: { ...source, ...ungrouped } }
            );
            expect(result.value).toEqual({ issues: [{ id: "0002" }] });
            expect(calls.filter((c) => c.objectType === "Issue").map((c) => c.query?.limit)).toEqual([17]);
            const east = yield* executeQuery(
                issues(and(explicit, project(eq(field("p", "id"), literal("3"))))),
                { reader: source }
            );
            expect(east.value).toEqual({ issues: [] });
        })
    );

    it.effect("looks up a parent's primary key as a scalar, and no other equal field", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory.map((p) => (["10", "20"].includes(p.id) ? { ...p, title: "Atlas" } : p)),
                Issue: Array.from({ length: 600 }, (_, n) => issue(n, String(n % 30))),
            });
            const scalar = yield* executeQuery(
                issues(project(eq(field("p", "id"), literal("10"))), { limit: 3 }),
                {
                    reader: source,
                }
            );
            expect(ids(scalar.value)).toEqual(["0580", "0550", "0520"]);
            expect(reads(calls)).toEqual(["Project 1", "Issue 3"]);
            expect(calls[1]?.query?.where).toMatchObject({ kind: "eq", value: { right: literal("10") } });
            calls.length = 0;
            // Two projects share the title, so it names a set of parents, not one.
            const shared = yield* executeQuery(
                issues(project(eq(field("p", "title"), literal("Atlas"))), { limit: 3 }),
                { reader: source }
            );
            expect(ids(shared.value)).toEqual(["0590", "0580", "0560"]);
            expect(reads(calls, 2)).toEqual(["Issue 17", "Project 17", "Issue 3"]);
            expect(calls.at(-1)?.query?.where).toMatchObject({ kind: "in" });
        })
    );

    it.effect("resolves a one-to-many link by the parents its matching rows name", () =>
        Effect.gen(function* () {
            const data = {
                Project: directory.slice(0, 40),
                Issue: Array.from({ length: 600 }, (_, n) => ({
                    ...issue(n, String(n % 30)),
                    title: n % 30 === 7 || n % 30 === 12 ? "Bug" : "Open",
                })),
            };
            const { source, calls } = reader(data);
            const reference = reader(data).source;
            const run = (where: Expression, flip?: boolean, page?: QueryPage) =>
                Effect.gen(function* () {
                    calls.length = 0;
                    const query = projectsWith(where, flip, page);
                    const answer = yield* executeQuery(query, { reader: source });
                    expect(answer.value).toEqual(
                        (yield* executeQuery(query, { reader: reference, strategy: "reference" })).value
                    );
                    return (answer.value as { projects: { id: string }[] }).projects.map((row) => row.id);
                });
            const bug = eq(field("i", "title"), literal("Bug"));
            // A filter on the issue's primary key is a scalar: its project is the only candidate.
            expect(yield* run(eq(field("i", "id"), literal("0575")))).toEqual(["5"]);
            expect(reads(calls)).toEqual(["Issue 1", "Project all"]);
            // Several matching issues per project: each project appears once.
            expect(yield* run(and(bug, gt(field("i", "rank"), literal(400))))).toEqual(["12", "7"]);
            expect(reads(calls)).toEqual(["Issue 17", "Project all"]);
            // The first page holds the window. Check only projects the issue probe did not prove.
            expect(yield* run(bug, undefined, { limit: 1 })).toEqual(["12"]);
            expect(reads(calls, 2)).toEqual(["Issue 17", "Project 17", "Issue 4"]);
            expect(yield* run(bug, true)).toEqual(["12", "7"]);
            expect(reads(calls)).toEqual(["Issue 256", "Project all"]);
            // Even when hundreds of issues match, one bounded page of projects suffices.
            const open = eq(field("i", "title"), literal("Open"));
            expect(yield* run(open, undefined, { limit: 1 })).toEqual(["0"]);
            expect(calls.filter((c) => c.objectType === "Project").map((c) => c.query?.limit)).toEqual([17]);
            expect(calls.length).toBeLessThanOrEqual(4);
            expect(yield* run(bug, false)).toEqual(["12", "7"]);
            expect(calls[0]?.objectType).toBe("Project");
            expect(calls.every((c) => c.query?.limit !== undefined)).toBe(true);
            expect(calls.length).toBeLessThan(10);
        })
    );

    it.effect("an adaptive predicate cannot reverse a root-first hint on another link predicate", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({
                Project: directory,
                Issue: Array.from({ length: 600 }, (_, n) => issue(n, String(n))),
            });
            const rootFirst = project(eq(field("p", "id"), literal("1")), false);
            const result = yield* executeQuery(issues(and(rootFirst, matching), { limit: 1 }), {
                reader: source,
            });
            expect(ids(result.value)).toEqual(["0001"]);
            // The match is sparse enough to probe West again. Only that predicate may flip.
            const probes = calls.filter((c) => c.objectType === "Project" && c.query?.limit === 257);
            const firstProbe = calls.find((c) => c.objectType === "Project");
            expect(probes).toHaveLength(1);
            expect(probes[0]?.query?.where).toEqual(firstProbe?.query?.where);
        })
    );

    it.effect("flip chooses the side read first and never the result", () =>
        Effect.gen(function* () {
            const data = {
                // More projects in the region than one membership filter holds.
                Project: directory.slice(0, 300),
                Issue: Array.from({ length: 600 }, (_, n) => ({
                    ...issue(n, String(n % 400)),
                    title: n % 97 === 0 ? "Rare" : "Open",
                })),
            };
            const { source, calls } = reader(data);
            // Check the exact output and read sequence on this multi-page fixture.
            // The generated tests below compare both directions with the row-by-row interpreter.
            const run = (query: QueryDocument) =>
                Effect.gen(function* () {
                    calls.length = 0;
                    const answer = yield* executeQuery(query, { reader: { ...source, ...ungrouped } });
                    return answer.value;
                });
            const rare = (flip?: boolean) =>
                issues(
                    and(
                        eq(field("i", "title"), literal("Rare")),
                        project(eq(field("p", "title"), literal("West")), flip)
                    ),
                    { limit: 4 }
                );
            // Issue 388 names a project that does not exist.
            const expected = { issues: ["0582", "0485", "0291", "0194"].map((id) => ({ id })) };
            expect(yield* run(rare())).toEqual(expected);
            expect(reads(calls, 2)).toEqual(["Issue 17", "Project 17", "Project 6"]);
            // Every project in the region first, then the issues of each chunk of keys, merged in order.
            expect(yield* run(rare(true))).toEqual(expected);
            expect(reads(calls)).toEqual(["Project 256", "Project 256", "Issue 4", "Issue 4"]);
            const one = (flip?: boolean) =>
                issues(project(eq(field("p", "id"), literal("291")), flip), { limit: 1 });
            expect(yield* run(one())).toEqual({ issues: [{ id: "0291" }] });
            expect(reads(calls)).toEqual(["Project 1", "Issue 1"]);
            // The roots first, though the parent is known: ordered pages of issues, each checked.
            expect(yield* run(one(false))).toEqual({ issues: [{ id: "0291" }] });
            expect(reads(calls).slice(0, 2)).toEqual(["Issue 17", "Project 17"]);
            expect(reads(calls).filter((read) => read.startsWith("Issue"))).toEqual([
                "Issue 17",
                "Issue 256",
                "Issue 256",
            ]);
        })
    );

    it.effect("refuses a reader that keeps returning the same page", () =>
        Effect.gen(function* () {
            const { source } = reader({
                Project: directory,
                Issue: Array.from({ length: 256 }, (_, i) => issue(i, "3")),
            });
            let pages = 0;
            const result = yield* Effect.result(
                executeQuery(issues(), {
                    reader: {
                        ...source,
                        loadSubset: (type, scan) => {
                            if (type !== "Issue") return source.loadSubset(type, scan);
                            if (++pages > 3) return Effect.die("cursor loop");
                            return source.loadSubset(type, { ...scan, after: undefined });
                        },
                    },
                })
            );
            expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidResponse" } });
        })
    );

    it.effect("does not shift filters through disjunctions or authorize a hidden property", () =>
        Effect.gen(function* () {
            const { source, calls } = reader({ Project: directory, Issue: [issue(1, "3"), issue(2, "2")] });
            const answer = yield* executeQuery(issues(or(matching, eq(field("i", "id"), literal("0001")))), {
                reader: source,
            });
            expect(answer.value).toEqual({ issues: [{ id: "0002" }, { id: "0001" }] });
            expect(calls[0]?.objectType).toBe("Issue");
            const denied = yield* Effect.result(
                executeQuery(issues(), { reader: source, canReadProperty: (_, name) => name !== "projectId" })
            );
            expect(denied).toMatchObject({ _tag: "Failure", failure: { kind: "Forbidden" } });
        })
    );

    const smallInteger = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 }));
    const flips = Schema.Literals([0, 1, 2]);
    const flipOf = (n: number) => (n === 0 ? undefined : n === 1);
    it.effect.prop(
        "matches a direct join and the reference interpreter across ties, filters, windows and flips",
        [
            Schema.Array(Schema.Struct({ id: smallInteger, rank: smallInteger })),
            smallInteger,
            smallInteger,
            Schema.Literals([6, 22, 300]),
            Schema.Boolean,
            flips,
            Schema.Boolean,
            Schema.Boolean,
        ],
        ([values, offset, limit, parents, stale, flip, resume, narrow]) =>
            Effect.gen(function* () {
                const Project = directory.slice(0, parents);
                const Issue = values.map(({ id, rank }, i) =>
                    issue(i, id === 6 ? "missing" : String(id), rank)
                );
                const { source } = reader({ Project, Issue });
                // A cursor window has no offset.
                const after = resume ? { values: [4], key: "0001" } : undefined;
                const skip = after ? 0 : offset;
                // A second condition on the link. It is selective for some directories and not for
                // others, so one link can be resolved while the other is checked page by page.
                const second = project(lt(field("p", "id"), literal("2")));
                const query = issues(
                    and(
                        gt(field("i", "rank"), literal(1)),
                        project(eq(field("p", "title"), literal("West")), flipOf(flip)),
                        ...(narrow ? [second] : [])
                    ),
                    after ? { after, limit } : { offset, limit }
                );
                const expected = Issue.filter(
                    (row) =>
                        row.rank > 1 &&
                        (!after || row.rank < 4 || (row.rank === 4 && row.id > after.key)) &&
                        Project.some((p) => p.id === row.projectId && p.title === "West") &&
                        (!narrow || Project.some((p) => p.id === row.projectId && p.id < "2"))
                )
                    .sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id))
                    .slice(skip, skip + limit)
                    .map(({ id }) => ({ id }));
                const keys = [...new Set(Issue.map((row) => row.projectId))];
                const result = yield* executeQuery(query, {
                    reader: { ...source, referenceKeys: () => Effect.succeed(stale ? keys.slice(1) : keys) },
                });
                expect(result.value).toEqual({ issues: expected });
                expect(result.value).toEqual(
                    (yield* executeQuery(query, { reader: source, strategy: "reference" })).value
                );
            }),
        { arbitrary: { runs: 150 } }
    );

    it.effect.prop(
        "matches the reference interpreter through a one-to-many link",
        [
            Schema.Array(Schema.Struct({ id: smallInteger, rank: smallInteger })),
            smallInteger,
            smallInteger,
            smallInteger,
            flips,
            Schema.Boolean,
        ],
        ([values, threshold, offset, limit, flip, windowed]) =>
            Effect.gen(function* () {
                const Project = directory.slice(0, 7);
                const Issue = values.map(({ id, rank }, i) =>
                    issue(i, id === 7 ? "missing" : String(id), rank)
                );
                const { source } = reader({ Project, Issue });
                const query = projectsWith(
                    gt(field("i", "rank"), literal(threshold)),
                    flipOf(flip),
                    windowed ? { offset, limit } : undefined
                );
                const matched = Project.filter((p) =>
                    Issue.some((row) => row.projectId === p.id && row.rank > threshold)
                ).map(({ id }) => ({ id }));
                const result = yield* executeQuery(query, { reader: source });
                expect(result.value).toEqual({
                    projects: windowed ? matched.slice(offset, offset + limit) : matched,
                });
                expect(result.value).toEqual(
                    (yield* executeQuery(query, { reader: source, strategy: "reference" })).value
                );
            }),
        { arbitrary: { runs: 150 } }
    );
});

it("point queries with and without inputs do not recompile unrelated types", async () => {
    let visits = 0;
    const ir: OntologyIR = {
        types: [],
        functions: [],
        linkTypes: [],
        actionTypes: [
            {
                name: "unrelated",
                get displayName() {
                    visits++;
                    return "Unrelated";
                },
                parameters: [],
            },
        ],
        objectTypes: [
            {
                name: "Row",
                displayName: "Row",
                pluralDisplayName: "Rows",
                primaryKey: "id",
                properties: [{ name: "id", displayName: "ID", type: IRType.string({}) }],
            },
        ],
    };
    compileEffectSchemas(ir);
    expect(visits).toBeGreaterThan(0);
    visits = 0;
    for (const typed of [false, true]) {
        const value = await Effect.runPromise(
            executeQuery(
                {
                    inputs: typed ? [{ name: "id", displayName: "ID", type: IRType.string({}) }] : undefined,
                    select: [
                        sub("rows", {
                            from: { binding: "r", source: { objectType: "Row" } },
                            where: eq(field("r", "id"), typed ? input("id") : literal("x")),
                            select: [selectField("id", field("r", "id"))],
                        }),
                    ],
                },
                {
                    reader: { ir, loadSubset: () => Effect.succeed([{ key: "x", value: { id: "x" } }]) },
                    inputs: typed ? { id: "x" } : undefined,
                }
            )
        );
        expect(value.value).toEqual({ rows: [{ id: "x" }] });
        expect(visits).toBe(0);
    }
});

describe("named ontology joins", () => {
    const joined = (flip?: boolean, outer?: string): QueryDocument => ({
        select: [
            sub("projects", {
                from: { source: { objectType: "Project", ontology: outer }, binding: "p" },
                where: exists(
                    {
                        from: { source: { objectType: "Issue", ontology: "queue" }, binding: "q" },
                        where: and(
                            eq(field("q", "projectId"), field("p", "id")),
                            gt(field("q", "rank"), literal(0))
                        ),
                    },
                    { flip }
                ),
                select: [selectField("id", field("p", "id"))],
            }),
        ],
    });
    it.effect("semijoins push matching keys into a different authority without delegating that join", () =>
        Effect.gen(function* () {
            const Project = Array.from({ length: 10000 }, (_, i) => ({ id: "p" + i }));
            const local = reader({ Project, Issue: [{ id: "hidden", rank: 3, projectId: "p4" }] });
            const remote = reader({
                Issue: [
                    { id: "i", projectId: "p37", rank: 1 },
                    { id: "j", projectId: "p7", rank: 3 },
                    { id: "k", projectId: "p4", rank: 0 },
                ],
            });
            const result = yield* executeQuery(joined(), {
                reader: { ...local.source, semijoin: () => Effect.die("wrong planner") },
                sources: { queue: remote.source },
            });
            expect(result.value).toEqual({ projects: [{ id: "p37" }, { id: "p7" }] });
            expect(local.calls.map((c) => c.objectType)).toEqual(["Project"]);
            expect(remote.calls.map((c) => c.objectType)).toEqual(["Issue"]);
            expect(
                evaluateQuery(
                    Project.map((value) => ({ key: value.id, value })),
                    local.calls[0]!.query!
                )
            ).toHaveLength(2);
        })
    );
    it.effect.prop(
        "matches separate reads across same-named objects, aliases, flips and missing keys",
        [
            Schema.Array(
                Schema.Struct({
                    project: Schema.Literals(["a", "b", "c"]),
                    rank: Schema.Literals([-1, 0, 1]),
                })
            ),
            Schema.Literals(["auto", "forward", "reverse"]),
            Schema.Boolean,
        ],
        ([values, direction, namedRoot]) =>
            Effect.gen(function* () {
                const Issue = values.map(({ project, rank }, i) => ({
                    id: "i" + i,
                    projectId: project,
                    rank,
                }));
                const directory = reader({
                    Project: projects,
                    Issue: [{ id: "other", projectId: "c", rank: 5 }],
                });
                const queue = reader({ Issue, Project: [{ id: "c" }] });
                const expected = {
                    projects: projects
                        .filter((p) => Issue.some((i) => i.projectId === p.id && i.rank > 0))
                        .map(({ id }) => ({ id })),
                };
                const document = joined(
                    direction === "auto" ? undefined : direction === "reverse",
                    namedRoot ? "directory" : undefined
                );
                for (const strategy of ["planned", "reference"] as const) {
                    const { value } = yield* executeQuery(document, {
                        reader: namedRoot ? reader({}).source : directory.source,
                        sources: { directory: directory.source, queue: queue.source },
                        strategy,
                    });
                    expect(value).toEqual(expected);
                }
            })
    );
});
