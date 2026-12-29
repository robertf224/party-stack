import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodePlatform } from "@party-stack/node-runtime";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost } from "@party-stack/ontology-host";
import { onEnter } from "@party-stack/ontology-spec";
import { schema as s } from "@party-stack/ontology-spec";
import { subscribe } from "@party-stack/ontology-spec/program";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";
import { workflowAction, workflowOntology } from "@party-stack/ontology-subscriptions";
import { build, implementation } from "@party-stack/ontology/module";
import { Effect, Schedule } from "effect";
import { expect, test } from "vite-plus/test";
import { testPostgres } from "./postgres.test-support";

// Release review is shared by multiple apps. Each accepted install must
// survive a process restart and use the same receipt when the UI reconnects.
// Cross both the concurrency limit and the per-wake budget of 32.
const queued = Array.from({ length: 35 }, (_, i) => ({ app: "reader-" + i, release: "A" }));
const approval = { id: s.string() };
const install = { app: s.string(), release: s.string() };
const catalog = s.ontology({
    id: "review",
    objectTypes: {
        Automation: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), subscription: s.subscription() },
        }),

        Approval: s.objectType({ primaryKey: "id", properties: approval }),
        Queued: s.objectType({ primaryKey: "app", properties: install }),
        Install: s.objectType({ primaryKey: "app", properties: install }),
    },
    actionTypes: ({ createObject }) => ({
        register: s.actionType({
            parameters: { id: s.string(), definition: s.unknown() },
            program: ({ id, definition }) => [
                createObject("Automation", { id, subscription: subscribe(definition) }),
            ],
        }),
        enqueue: s.actionType({
            parameters: {},
            program: () => queued.map((item) => createObject("Queued", item)),
        }),
        request: s.actionType({ parameters: install, returnType: s.workflowRun() }),
        approve: s.actionType({ parameters: approval, program: (args) => [createObject("Approval", args)] }),
        install: s.actionType({ parameters: install, program: (args) => [createObject("Install", args)] }),
    }),
});
const release = build(
    implementation({
        ontology: catalog,
        objects: {
            Automation: [
                {
                    id: "review",
                    subscription: onEnter(
                        queryBuilder<typeof catalog.Type>()
                            .from({ q: "Queued" })
                            .select(({ q }) => ({ app: q.app, release: q.release })),
                        { actionType: "request", concurrency: 4 }
                    ),
                },
            ],
        },
        actions: {
            request: {
                component: workflowAction,
                run: ({ query, waitFor, parameters, applyAction }) => {
                    waitFor(
                        query
                            .from({ a: "Approval" })
                            .where(({ a }) => eq(a.id, parameters.release))
                            .select(({ a }) => ({ id: a.id }))
                    );
                    applyAction("install", parameters);
                },
            },
        },
    })
);

test.each(["manual", "automatic"])(
    "%s installs resume after a cold reopen and a single shared approval",
    async (mode) => {
        const dir = await mkdtemp(join(tmpdir(), "daybreak-review-"));
        const postgres = process.env.PARTY_STACK_TEST_POSTGRES_URL;
        const platform = postgres ? testPostgres(postgres) : nodePlatform({ dataDirectory: dir });
        const expected = mode === "manual" ? queued.slice(0, 6) : queued;
        const requests =
            mode === "manual"
                ? expected.map((parameters, i) => ({ id: "accept-" + i, name: "request", parameters }))
                : [{ id: "queue", name: "enqueue", parameters: {} }];
        const boot = Effect.gen(function* () {
            const credential = Symbol();
            const host = yield* makeHost({
                installation: {
                    authenticate: (token: symbol) =>
                        Effect.succeed(token === credential ? "installer" : undefined),
                    authorize: (user, plan) => Effect.succeed(user === "installer" && plan.name === "apps"),
                },
            });
            yield* host.deploy("apps", release, { credential });
            const view = yield* (yield* host.bind("apps", catalog)).get({ user: "editor" });
            const worker = yield* (yield* host.bind("apps", catalog)).get({ user: "installer" });
            const dashboard = yield* (mode === "manual" ? view : worker).openExport(workflowOntology);
            const settle = (status: string) =>
                dashboard.backend.query(objectSubset("WorkflowRun")).pipe(
                    Effect.repeat({
                        schedule: Schedule.spaced("50 millis"),
                        times: 240,
                        while: ({ rows }) =>
                            rows.length !== expected.length ||
                            rows.some(({ value }) => value.status !== status),
                    }),
                    Effect.map(({ rows }) => rows.map(({ value }) => value.status))
                );
            const submit = Effect.forEach(requests, (r) => view.backend.applyAction(r), { concurrency: 3 });
            return { backend: view.backend, settle, submit };
        });
        try {
            await Effect.runPromise(
                Effect.gen(function* () {
                    const receipts = yield* Effect.scoped(
                        Effect.gen(function* () {
                            const { backend, settle, submit } = yield* boot;
                            const receipts = yield* submit;
                            expect(yield* settle("waiting")).toEqual(expected.map(() => "waiting"));
                            expect((yield* backend.query(objectSubset("Install"))).rows).toEqual([]);
                            return receipts;
                        })
                    );
                    yield* Effect.scoped(
                        Effect.gen(function* () {
                            const { backend, settle, submit } = yield* boot;
                            expect(yield* submit).toEqual(receipts);
                            yield* backend.applyAction({
                                id: "approve-once",
                                name: "approve",
                                parameters: { id: "A" },
                            });
                            expect(yield* settle("completed")).toEqual(expected.map(() => "completed"));
                            const installs = (yield* backend.query(objectSubset("Install"))).rows;
                            expect(installs).toHaveLength(expected.length);
                            expect(installs.map((row) => row.value)).toEqual(
                                expect.arrayContaining(expected)
                            );
                        })
                    );
                }).pipe(Effect.provide(platform))
            );
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    },
    45000
);
