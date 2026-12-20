import { makeOntologyReplica } from "@party-stack/ontology";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { compileQuery } from "@party-stack/ontology/query";
import { MemoryRuntime, Runtimes, Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test, vi } from "vite-plus/test";
import ontology from "../ontology/ontology.js";
import { actionSearch, recentTasks } from "./queries.js";
import type { SalesforceTaskManagerOntology, Task } from "../ontology/generated/types.js";

test("the board follows the newest tasks when an edit displaces a row from its window", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owner = yield* (yield* Runtimes).acquire({ owner: "test", namespace: "board-owner" });
                const backend = yield* makeOwnedBackend({ ir: ontology, mutators: {} }).pipe(
                    Effect.provideService(Runtime, owner)
                );
                const put = (id: string, time: number) =>
                    backend.storage.transaction((tx) => {
                        const timestamp = Temporal.Instant.fromEpochMilliseconds(time);
                        const task: Task = {
                            Id: id,
                            Status: "Not Started",
                            Priority: "Normal",
                            CreatedDate: timestamp,
                            LastModifiedDate: timestamp,
                            CreatedById: "user",
                            LastModifiedById: "user",
                            OwnerId: "user",
                            IsClosed: false,
                        };
                        return tx.put("Task", task);
                    });
                yield* put("first", 1);
                yield* put("second", 2);
                const view = yield* makeOntologyReplica<SalesforceTaskManagerOntology>({
                    id: "board",
                    ir: ontology,
                    backend,
                });
                const live = view.liveQuery(recentTasks(1));
                const stop = live.subscribe(() => {});
                yield* Effect.addFinalizer(() => Effect.sync(stop));
                const expectTask = (Id: string) =>
                    Effect.promise(() =>
                        vi.waitFor(() => {
                            expect(live.getSnapshot()).toMatchObject({ status: "ready", data: [{ Id }] });
                        })
                    );
                yield* expectTask("second");
                yield* put("third", 3);
                yield* expectTask("third");
            })
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
    );
});

test("metadata search trims exact names and bounds case-insensitive browsing", () => {
    const document = (text: string, exact: boolean) => compileQuery(actionSearch(text, exact)).document;
    const exact = document("  createTask ", true);
    expect(exact).toEqual(document("createTask", true));
    expect(exact).toMatchObject({ select: [{ value: { query: { where: { kind: "eq" } } } }] });
    expect(document("create", false)).toMatchObject({
        select: [{ value: { query: { where: { kind: "ilike" }, page: { limit: 50 } } } }],
    });
});
