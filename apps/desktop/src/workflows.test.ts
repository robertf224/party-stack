import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodePlatform } from "@party-stack/node-runtime";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost } from "@party-stack/ontology-host";
import { schema as s } from "@party-stack/ontology-spec";
import { eq } from "@party-stack/ontology-spec/query";
import { build, module } from "@party-stack/ontology/module";
import { Effect, Schedule } from "effect";
import { expect, test } from "vite-plus/test";
import { testPostgres } from "./postgres.test-support";

// Release review is shared by multiple apps. Each accepted install must
// survive a process restart and use the same receipt when the UI reconnects.
const approval = { id: s.string() };
const install = { app: s.string(), release: s.string() };
const catalog = s.ontology({
    id: "review",
    objectTypes: {
        Approval: s.objectType({ primaryKey: "id", properties: approval }),
        Install: s.objectType({ primaryKey: "app", properties: install }),
    },
    actionTypes: ({ createObject }) => ({
        request: s.actionType({ parameters: install, returnType: s.workflowRun() }),
        approve: s.actionType({ parameters: approval, program: (args) => [createObject("Approval", args)] }),
        install: s.actionType({ parameters: install, program: (args) => [createObject("Install", args)] }),
    }),
});
const release = build(
    module({
        ontology: catalog,
        actions: {
            request: {
                workflow: ({ query, waitFor, parameters, invoke }) => {
                    waitFor(
                        query
                            .from({ a: "Approval" })
                            .where(({ a }) => eq(a.id, parameters.release))
                            .select(({ a }) => ({ id: a.id }))
                    );
                    invoke("install", parameters);
                },
            },
        },
    })
);

test("concurrent installs resume after a cold reopen and a single shared approval", async () => {
    const dir = await mkdtemp(join(tmpdir(), "daybreak-review-"));
    const postgres = process.env.PARTY_STACK_TEST_POSTGRES_URL;
    const platform = postgres ? testPostgres(postgres) : nodePlatform({ dataDirectory: dir });
    const requests = Array.from({ length: 6 }, (_, i) => ({
        id: "accept-" + i,
        name: "request",
        parameters: { app: "reader-" + i, release: "A" },
    }));
    const boot = Effect.gen(function* () {
        const host = yield* makeHost({ resolvePrincipal: ({ user }) => Effect.succeed({ user }) });
        yield* host.deploy("apps", release, { runAs: "installer" });
        const view = yield* (yield* host.bind("apps", catalog)).get({ user: "editor" });
        const dashboard = yield* view.workflows!;
        const settle = (status: string) =>
            dashboard.backend.query(objectSubset("WorkflowRun")).pipe(
                Effect.repeat({
                    schedule: Schedule.spaced("25 millis"),
                    times: 120,
                    while: ({ rows }) =>
                        rows.length !== requests.length || rows.some(({ value }) => value.status !== status),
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
                        expect(yield* settle("waiting")).toEqual(requests.map(() => "waiting"));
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
                        expect(yield* settle("completed")).toEqual(requests.map(() => "completed"));
                        const installs = (yield* backend.query(objectSubset("Install"))).rows;
                        expect(installs).toHaveLength(requests.length);
                        expect(installs.map((row) => row.value)).toEqual(
                            expect.arrayContaining(requests.map((x) => x.parameters))
                        );
                    })
                );
            }).pipe(Effect.provide(platform))
        );
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}, 45000);
