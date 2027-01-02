import { it } from "@effect/vitest";
import {
    queryData,
    requestBudget,
    BackendError,
    type ActionRequest,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import { deploy, makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { schema as s } from "@party-stack/ontology-spec";
import { continueDelivery, subscribe, updateObject } from "@party-stack/ontology-spec/program";
import { and, count, eq, lte, map, now } from "@party-stack/ontology-spec/query";
import { encodeValue } from "@party-stack/ontology-storage/driver";
import { buildModule, hasOntologyStorage } from "@party-stack/ontology-storage/module";
import { Runtime } from "@party-stack/runtime";
import { program as workflow, compileWorkflow, type DeliveryPlan } from "@party-stack/workflows";
import { Fiber, Deferred, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { deliverPrivate } from "./delivery.js";
import { deliveryStore as workflowStore } from "./deliveryStore.js";
import { fixture } from "./fixture.js";
import { reconcileActivities } from "./modules.js";
import { activateDeliveries, deliveryScope as workflowScope } from "./receivers.js";

/** Exercise program authoring against real durable receivers without a host. */
const activateWorkflows = (...args: Parameters<typeof activateDeliveries>) =>
    Effect.map(activateDeliveries(...args), ({ runner, store }) => ({
        store: {
            ...store,
            // White-box crash probes stop between claiming and delivering a message.
            // Use the same live subscription identity required by the private action.
            claim: (row: { id: string; version: number }) =>
                Effect.gen(function* () {
                    const wake = yield* store.lookup(row.id);
                    return wake ? yield* store.claim(row, wake.subscriptionId) : undefined;
                }),
        },
        state: runner.state,
        start: (program: DeliveryPlan<unknown>, request: Parameters<typeof runner.start>[1]) =>
            Effect.suspend(() => runner.start(compileWorkflow(args[0].ir, program), request)),
    }));

const ontology = s.ontology({
    id: "recruiting",
    objectTypes: {
        Clearance: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), verified: s.boolean(), effective: s.timestamp() },
        }),
        Application: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), candidate: s.string(), eligible: s.boolean() },
        }),
        Credit: s.objectType({
            primaryKey: "application",
            properties: { application: s.string(), clearance: s.string() },
        }),
        Decision: s.objectType({
            primaryKey: "candidate",
            properties: { candidate: s.string(), message: s.string() },
        }),
    },
    actionTypes: ({ createObject }) => ({
        request: s.actionType({ parameters: { candidate: s.string() }, returnType: s.string() }),
        credit: s.actionType({
            parameters: { application: s.string(), clearance: s.string() },
            program: (args) => [createObject("Credit", args)],
        }),
        close: s.actionType({
            parameters: { candidate: s.string(), message: s.string() },
            program: (args) => [createObject("Decision", args)],
        }),
    }),
});
const review = (message: string, timeoutMs?: number) =>
    workflow({
        ontology,
        parameters: { candidate: s.string() },
        steps: ({ parameters, applyAction, waitFor, forEach, query }) => {
            const clearance = applyAction("request", parameters);
            const verified = query
                .from({ c: "Clearance" })
                .where(({ c }) => and(eq(c.id, clearance), eq(c.verified, true), lte(c.effective, now())))
                .select(({ c }) => ({ id: c.id }));
            waitFor(verified, { timeoutMs });
            const applications = query
                .from({ a: "Application" })
                .where(({ a }) => and(eq(a.candidate, parameters.candidate), eq(a.eligible, true)))
                .select(({ a }) => ({ application: a.id, clearance }));
            forEach(applications, (row) =>
                applyAction("credit", { application: row.application, clearance: row.clearance })
            );
            applyAction("close", { candidate: parameters.candidate, message });
            return { clearance };
        },
    });
const input = { id: "event", parameters: { candidate: "ada" } };
const unavailable = (outcome: "unknown" | "not-committed" = "unknown") =>
    new BackendError({
        operation: "applyAction",
        kind: "Unavailable",
        retryable: true,
        actionOutcome: outcome,
        message: "connection closed",
    });
const setup = Effect.gen(function* () {
    const { open, slot } = yield* fixture();
    let calls = 0;
    const host = Effect.fnUntraced(function* (resultRetentionMs?: number) {
        const runtime = yield* open;
        const owner = yield* makeOwnedBackend({
            ir: ontology,
            resultRetentionMs,
            mutators: {
                request: (_tx, { parameters }) =>
                    Effect.sync(() => {
                        calls++;
                        return "report-" + String(parameters.candidate);
                    }),
            },
        }).pipe(Effect.provideService(Runtime, runtime));
        const start = (backend: OntologyBackendService = owner, identity = "staff") =>
            activateWorkflows({ ir: ontology, owner, backend, identity }).pipe(
                Effect.provideService(Runtime, runtime)
            );
        const application = (id: string, candidate = "ada", eligible = true) =>
            owner.storage.transaction((tx) => tx.put("Application", { id, candidate, eligible }));
        const approve = (at = 0, candidate = "ada") =>
            owner.storage.transaction((tx) =>
                tx.put("Clearance", {
                    id: "report-" + candidate,
                    effective: Temporal.Instant.fromEpochMilliseconds(at),
                    verified: true,
                })
            );
        const lookup = (type: string, id: string) => owner.storage.read((tx) => tx.get(type, id));
        const check = (id: string) => lookup("Credit", id);
        const decision = (id = "ada") => lookup("Decision", id);
        return { runtime, owner, start, application, approve, check, decision, wake: runtime.scheduler.wake };
    });
    return { host, slot, calls: () => calls };
});
it("an upgrade replaces obsolete private handlers and validates all remaining installations", ({
    expect,
}) => {
    const previous = encodeValue({ name: "jobs", receive: { obsolete: "progress" } });
    const current = encodeValue({ name: "jobs" });
    const other = encodeValue({ name: "mail" });
    const release = new Map([["jobs", current]]);
    expect(reconcileActivities([previous, other], release)).toEqual({
        activities: [{ name: "jobs" }, { name: "mail" }],
        update: [current, other],
    });
    expect(reconcileActivities([current, other], release).update).toBeUndefined();
    expect(() => reconcileActivities([previous], new Map())).toThrow();
    expect(() => reconcileActivities([other], new Map([["jobs", other]]))).toThrow();
    expect(() => reconcileActivities([other, other], release)).toThrow();
});

it.effect(
    "each keyed row resumes its own body with only the original snapshot and captured inputs",
    ({ expect }) =>
        Effect.gen(function* () {
            const { host, calls } = yield* setup;
            const scope = yield* Scope.fork(yield* Effect.scope);
            const first = yield* Scope.provide(host(), scope);
            const live = yield* Scope.provide(first.start(), scope);
            yield* first.runtime.scheduler.start;
            for (const id of ["a", "b", "c"]) yield* first.application(id);
            const source = workflow({
                ontology,
                parameters: { candidate: s.string() },
                steps: ({ query, parameters, applyAction, forEach, sleep, caseWhen }) => {
                    const rows = query
                        .from({ a: "Application" })
                        .where(({ a }) => eq(a.candidate, parameters.candidate))
                        .select(({ a }) => ({ application: a.id }));
                    forEach(rows, (row) => {
                        const clearance = applyAction("request", { candidate: row.application });
                        sleep(50);
                        caseWhen(
                            {
                                when: eq(row.application, "b"),
                                then: () => {
                                    applyAction("credit", {
                                        application: row.application,
                                        clearance: parameters.candidate,
                                    });
                                },
                            },
                            {
                                else: () => {
                                    applyAction("credit", { application: row.application, clearance });
                                },
                            }
                        );
                    });
                    applyAction("close", { candidate: parameters.candidate, message: "all done" });
                },
            });
            yield* live.start(source, input);
            yield* first.wake;
            expect((yield* live.state(input.id))?.status).toBe("sleeping");
            expect(calls()).toBe(1);
            yield* Scope.close(scope, Exit.void);
            const cold = yield* host();
            const restarted = yield* cold.start();
            yield* cold.runtime.scheduler.start;
            yield* cold.application("late");
            for (let i = 0; i < 3; i++) {
                expect(yield* cold.decision()).toBeUndefined();
                yield* TestClock.adjust(50);
                yield* cold.wake;
            }
            expect(calls()).toBe(3);
            expect((yield* restarted.state(input.id))?.status).toBe("completed");
            expect(yield* cold.check("a")).toMatchObject({ clearance: "report-a" });
            expect(yield* cold.check("b")).toMatchObject({ clearance: "ada" });
            expect(yield* cold.check("c")).toMatchObject({ clearance: "report-c" });
            expect(yield* cold.check("late")).toBeUndefined();
            expect(yield* cold.decision()).toMatchObject({ message: "all done" });
        })
);

const provide = Effect.fnUntraced(function* () {
    return yield* (yield* setup).host();
});

it.effect("only the chosen branch runs after eviction and both arms share the tail", ({ expect }) =>
    Effect.gen(function* () {
        const plan = workflow({
            ontology,
            parameters: { candidate: s.string() },
            steps: ({ caseWhen, applyAction, parameters, sleep }) => {
                const report = applyAction("request", parameters);
                const decide = (message: string) =>
                    applyAction("close", { candidate: parameters.candidate, message });
                caseWhen(
                    {
                        when: eq(report, "report-ada"),
                        then: () => {
                            sleep(200);
                            decide("accepted");
                        },
                    },
                    {
                        else: () => {
                            sleep(100);
                            decide("rejected");
                        },
                    }
                );
                applyAction("credit", { application: parameters.candidate, clearance: report });
                return { report };
            },
        });
        expect(Object.keys(plan.receivers)).toHaveLength(7);
        const { host, calls } = yield* setup;
        const scope = yield* Scope.fork(yield* Effect.scope);
        const old = yield* Scope.provide(host(), scope);
        const runner = yield* Scope.provide(old.start(), scope);
        yield* old.runtime.scheduler.start;
        yield* runner.start(plan, input);
        yield* runner.start(plan, { id: "other", parameters: { candidate: "grace" } });
        yield* old.wake;
        expect(calls()).toBe(2);
        expect((yield* runner.state(input.id))?.status).toBe("sleeping");
        expect((yield* runner.state("other"))?.status).toBe("sleeping");
        yield* Scope.close(scope, Exit.void);
        const fresh = yield* host();
        const next = yield* fresh.start();
        yield* fresh.runtime.scheduler.start;
        yield* TestClock.adjust(100);
        yield* fresh.wake;
        expect(yield* fresh.decision("grace")).toMatchObject({ message: "rejected" });
        expect(yield* fresh.decision()).toBeUndefined();
        yield* TestClock.adjust(100);
        yield* fresh.wake;
        expect(yield* fresh.decision()).toMatchObject({ message: "accepted" });
        for (const [id, candidate] of [
            [input.id, "ada"],
            ["other", "grace"],
        ] as const) {
            expect(yield* next.state(id)).toMatchObject({
                status: "completed",
                result: { report: "report-" + candidate },
            });
            expect(yield* fresh.check(candidate)).toMatchObject({ clearance: "report-" + candidate });
        }
        expect(calls()).toBe(2);
    })
);

it.effect(
    "a cold rollout resumes the pinned program with its first result at the exact activation time",
    ({ expect }) =>
        Effect.gen(function* () {
            const { host, slot, calls } = yield* setup;
            const first = yield* Scope.fork(yield* Effect.scope);
            const old = yield* Scope.provide(host(), first);
            const runner = yield* Scope.provide(old.start(), first);
            yield* old.runtime.scheduler.start;
            yield* old.application("alpha");
            yield* old.application("beta");
            yield* old.application("foreign", "other");
            yield* old.application("unrelated", "ada", false);
            const active = yield* runner.start(review("original"), input);
            expect(active.status).toEqual("pending");
            yield* old.wake;
            expect(yield* runner.state(input.id)).toMatchObject({ status: "waiting", metadata: { step: 1 } });
            yield* old.approve(1_200);
            yield* old.wake;
            expect(slot.at).toBe(1_200);
            yield* Scope.close(first, Exit.void);
            const fresh = yield* host();
            const next = yield* fresh.start();
            yield* fresh.runtime.scheduler.start;
            const again = yield* next.start(review("new"), input);
            expect(again.revision).toEqual(active.revision);
            yield* fresh.wake;
            expect(slot.at).toBe(1_200);
            yield* TestClock.adjust(1_200);
            yield* fresh.wake;
            expect(calls()).toBe(1);
            expect(yield* next.state(input.id)).toMatchObject({
                status: "completed",
                metadata: { step: 5 },
                result: { clearance: "report-ada" },
            });
            expect(yield* fresh.decision()).toEqual({ candidate: "ada", message: "original" });
            for (const id of ["alpha", "beta"])
                expect(yield* fresh.check(id)).toEqual({ application: id, clearance: "report-ada" });
            for (const id of ["foreign", "unrelated"]) expect(yield* fresh.check(id)).toBeUndefined();
            const duplicate = yield* next.start(review("new"), input);
            expect(duplicate.status).toBe("completed");
            expect(
                Exit.isFailure(
                    yield* Effect.exit(
                        next.start(review("new"), { ...input, parameters: { candidate: "someone-else" } })
                    )
                )
            ).toBe(true);
            const newRun = yield* next.start(review("new"), {
                id: "second",
                parameters: { candidate: "grace" },
            });
            expect(newRun.revision).not.toBe(active.revision);
            yield* fresh.approve(0, "grace");
            yield* fresh.wake;
            expect(yield* fresh.decision("grace")).toMatchObject({ message: "new" });
        })
);
it.effect("a finite wait releases the worker and times out without a write", ({ expect }) =>
    Effect.gen(function* () {
        const { host, slot } = yield* setup;
        const active = yield* host();
        const runner = yield* active.start();
        yield* active.runtime.scheduler.start;
        yield* runner.start(review("ready", 5_000), input);
        yield* active.wake;
        expect(slot.at).toEqual(5_000);
        yield* TestClock.adjust(5_000);
        yield* active.wake;
        expect(yield* runner.state(input.id)).toMatchObject({ status: "failed", failure: "Timeout" });
        yield* active.approve();
        yield* active.wake;
        expect(yield* active.decision()).toBeUndefined();
    })
);
it.effect(
    "the per-key batch and progress survive a lost reply, without incorporating unrelated late arrivals",
    ({ expect }) =>
        Effect.gen(function* () {
            const { owner, start, application, approve, runtime, wake, check, decision } = yield* provide();
            const sent: ActionRequest[] = [];
            const runner = yield* start({
                ...owner,
                applyAction: (request) =>
                    Effect.gen(function* () {
                        const result = yield* owner.applyAction(request);
                        if (request.name === "credit") {
                            sent.push(request);
                            if (sent.length === 2) return yield* unavailable();
                        }
                        return result;
                    }),
            });
            yield* runtime.scheduler.start;
            for (const id of ["a", "b", "c"]) yield* application(id);
            yield* approve();
            yield* runner.start(review("done"), input);
            yield* wake;
            expect(yield* runner.state(input.id)).toMatchObject({
                status: "retrying",
                metadata: { step: 3 },
                attempt: 1,
            });
            expect(yield* decision()).toBeUndefined();
            yield* application("delayed");
            yield* TestClock.adjust(1_000);
            yield* wake;
            expect(yield* runner.state(input.id)).toMatchObject({ status: "completed" });
            expect(sent).toHaveLength(4);
            expect(sent[2]).toEqual(sent[1]);
            expect(new Set(sent.map((r) => r.id)).size).toBe(3);
            expect(yield* check("delayed")).toBeUndefined();
            for (const id of ["a", "b", "c"]) expect(yield* check(id)).toMatchObject({ application: id });
        })
);

it.effect(
    "a lost reply with no retry guarantee is quarantined and a definite rejection is safe to retry",
    ({ expect }) =>
        Effect.gen(function* () {
            const { host, calls } = yield* setup;
            const { start, owner, wake, runtime } = yield* host();
            const sent: ActionRequest[] = [];
            const runner = yield* start({
                ...owner,
                // This simulated provider offers neither a global guarantee nor
                // the owned action's more specific retry contract.
                supportsIdempotency: false,
                actionCapabilities: [],
                applyAction: (request) =>
                    Effect.gen(function* () {
                        sent.push(request);
                        if (sent.length === 1) return yield* unavailable("not-committed");
                        yield* owner.applyAction(request);
                        return yield* unavailable();
                    }),
            });
            yield* runtime.scheduler.start;
            yield* runner.start(review("credit"), input);
            yield* wake;
            expect(yield* runner.state(input.id)).toMatchObject({ status: "retrying" });
            yield* TestClock.adjust(1000);
            yield* wake;
            expect(yield* runner.state(input.id)).toMatchObject({
                status: "uncertain",
                metadata: { step: 0 },
            });
            yield* TestClock.adjust(90_000);
            yield* wake;
            expect(calls()).toBe(1);
            expect(sent).toHaveLength(2);
            expect(sent[1]).toEqual(sent[0]);
        })
);

it.effect.each([59_998, 59_999, 60_000, 60_001, 60_002, 60_003, 60_004])(
    "a crash during a call reuses the invocation only while the receipt survives (%i ms retention)",
    (retention, { expect }) =>
        Effect.gen(function* () {
            const { host, calls, slot } = yield* setup;
            const first = yield* Scope.fork(yield* Effect.scope);
            const { start, owner, wake, runtime } = yield* Scope.provide(host(retention), first);
            const committed = yield* Deferred.make<void>();
            const sent: ActionRequest[] = [];
            const active = yield* Scope.provide(
                start({
                    ...owner,
                    applyAction: (request) =>
                        Effect.gen(function* () {
                            sent.push(request);
                            yield* owner.applyAction(request);
                            yield* Deferred.succeed(committed, undefined);
                            return yield* Effect.never;
                        }),
                }),
                first
            );
            yield* runtime.scheduler.start;
            yield* active.start(review("done"), input);
            yield* wake.pipe(Effect.forkIn(first));
            yield* Deferred.await(committed);
            expect(slot.at).toBe(60_000);
            yield* Scope.close(first, Exit.void);
            // Reopening before expiry may recheck the query but cannot steal the lease.
            yield* TestClock.adjust(59_999);
            const next = yield* host(retention);
            const resumed = yield* next.start({
                ...next.owner,
                applyAction: (request) => {
                    sent.push(request);
                    return next.owner.applyAction(request);
                },
            });
            yield* next.runtime.scheduler.start;
            yield* next.wake;
            expect(slot.at).toBe(60_000);
            expect(sent).toHaveLength(1);
            expect(yield* resumed.state(input.id)).toMatchObject({ status: "running" });
            yield* TestClock.adjust(1);
            yield* next.wake;
            expect(calls()).toBe(1);
            if (retention > 60_000) {
                expect(sent).toHaveLength(2);
                expect(sent[1]).toEqual(sent[0]);
                expect(yield* resumed.state(input.id)).toMatchObject({
                    status: "waiting",
                    metadata: { step: 1 },
                });
            } else {
                expect(sent).toHaveLength(1);
                expect(yield* resumed.state(input.id)).toMatchObject({ status: "uncertain" });
            }
        })
);

it.effect("an action after a wait uses current authorization", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, start, application, approve, runtime, wake, check, decision } = yield* provide();
        let allowed = true;
        const runner = yield* start({
            ...owner,
            applyAction: (request) =>
                allowed
                    ? owner.applyAction(request)
                    : Effect.fail(
                          new BackendError({
                              kind: "Forbidden",
                              operation: "applyAction",
                              message: "restricted",
                              retryable: false,
                          })
                      ),
        });
        yield* runtime.scheduler.start;
        yield* application("a");
        yield* runner.start(review("done"), input);
        yield* wake;
        allowed = false;
        yield* approve();
        yield* wake;
        expect(yield* runner.state(input.id)).toMatchObject({
            status: "failed",
            metadata: { step: 3 },
            failure: "Forbidden",
        });
        expect(yield* check("a")).toBeUndefined();
        expect(yield* decision()).toBeUndefined();
    })
);

it.effect("a wait read racing a commit cannot clear the new invalidation", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, start, approve, runtime, wake, decision } = yield* provide();
        const stale = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let firstRead = true;
        const runner = yield* start({
            ...owner,
            execute: (requestDocument, requestSettings) => {
                if (requestSettings?.coverage) return owner.execute(requestDocument, requestSettings);
                return (() => {
                    const query = requestDocument;
                    const options = requestSettings;
                    return queryData(owner, query, options).pipe(
                        Effect.tap(() =>
                            Effect.gen(function* () {
                                if (!firstRead) return;
                                firstRead = false;
                                yield* Deferred.succeed(stale, undefined);
                                yield* Deferred.await(release);
                            })
                        )
                    );
                })().pipe(Effect.map((data) => ({ data })));
            },
        });
        yield* runtime.scheduler.start;
        yield* runner.start(review("recorded"), input);
        const dispatch = yield* wake.pipe(Effect.forkScoped);
        yield* Deferred.await(stale);
        yield* approve();
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(dispatch);
        yield* wake;
        expect(yield* decision()).toMatchObject({ message: "recorded" });
    })
);

it.effect("creating a durable run joins its caller's transaction including rollback", ({ expect }) =>
    Effect.gen(function* () {
        const { host, slot, calls } = yield* setup;
        const { owner, runtime, wake } = yield* host();
        const runner = yield* activateWorkflows({
            ir: ontology,
            identity: "staff",
            owner,
            backend: owner,
        }).pipe(Effect.provideService(Runtime, runtime));
        const { store } = runner;
        const row = store.lookup(input.id);
        const hiddenLedger = hasOntologyStorage(runtime.tables, "workflow-" + store.partition);
        yield* runtime.scheduler.start;
        const create = runner
            .start(review("a"), {
                ...input,
                submission: { action: "schedule" },
            })
            .pipe(Effect.provideService(CurrentUser, "editor"));

        const before = slot.at;
        expect(
            yield* Effect.isFailure(
                runtime.tables.withTransaction(create.pipe(Effect.andThen(Effect.fail("rollback"))))
            )
        ).toBe(true);
        expect(slot.at).toEqual(before);
        expect(yield* runner.state(input.id)).toBeUndefined();
        expect(yield* row).toBeUndefined();
        expect(yield* hiddenLedger).toBe(false);
        yield* runtime.tables.withTransaction(create);
        expect((yield* row)?.checkpoint).toMatchObject({
            status: "pending",
            submission: { requestedBy: "editor" },
        });
        yield* wake;
        expect(calls()).toBe(1);
        expect((yield* row)?.checkpoint).toMatchObject({
            status: "waiting",
            metadata: { step: 1 },
            attempts: 1,
            values: expect.anything(),
        });
        expect(yield* hiddenLedger).toBe(false);
    })
);
it.effect("a later rejection cannot clear the ambiguity of an earlier dispatch", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, start, runtime, wake } = yield* provide();
        let attempts = 0;
        const runner = yield* start({
            ...owner,
            applyAction: () =>
                Effect.fail(
                    ++attempts === 1
                        ? unavailable()
                        : new BackendError({
                              operation: "applyAction",
                              kind: "Forbidden",
                              retryable: false,
                              message: "permission revoked",
                              actionOutcome: "not-committed",
                          })
                ),
        });
        yield* runtime.scheduler.start;
        yield* runner.start(review("a"), input);
        yield* wake;
        yield* TestClock.adjust(1_000);
        yield* wake;
        expect(yield* runner.state(input.id)).toMatchObject({ status: "uncertain", failure: "Forbidden" });
    })
);

it.effect(
    "relative and absolute sleeps survive reactivation and unrelated writes without drift",
    ({ expect }) =>
        Effect.gen(function* () {
            const { host, slot } = yield* setup;
            const program = workflow({
                ontology,
                parameters: { delay: s.integer(), at: s.timestamp() },
                steps: ({ parameters, sleep, sleepUntil, applyAction }) => {
                    sleep(parameters.delay);
                    sleepUntil(parameters.at);
                    sleep(0);
                    sleepUntil(Temporal.Instant.fromEpochMilliseconds(0));
                    applyAction("close", { candidate: "ada", message: "done" });
                },
            });
            const first = yield* Scope.fork(yield* Effect.scope);
            const old = yield* Scope.provide(host(), first);
            const runner = yield* Scope.provide(old.start(), first);
            yield* old.runtime.scheduler.start;
            yield* runner.start(program, {
                id: "delayed",
                parameters: {
                    delay: 500,
                    at: Temporal.Instant.fromEpochNanoseconds(900_000_001n),
                },
            });
            yield* TestClock.adjust(50);
            yield* old.wake;
            expect(yield* runner.state("delayed")).toMatchObject({ status: "sleeping", deadline: 550 });
            yield* TestClock.adjust(250);
            yield* Scope.close(first, Exit.void);
            const fresh = yield* host();
            const resumed = yield* fresh.start();
            yield* fresh.runtime.scheduler.start;
            yield* fresh.application("unrelated");
            yield* fresh.wake;
            expect(slot.at).toBe(550);
            yield* TestClock.adjust(250);
            yield* fresh.wake;
            expect(yield* resumed.state("delayed")).toMatchObject({
                status: "sleeping",
                metadata: { step: 1 },
                deadline: 901,
            });
            expect(slot.at).toBe(901);
            yield* TestClock.adjust(350);
            yield* fresh.wake;
            expect(yield* fresh.decision()).toBeUndefined();
            yield* TestClock.adjust(1);
            yield* fresh.wake;
            expect((yield* fresh.decision())?.message).toBe("done");
            expect(yield* resumed.state("delayed")).toMatchObject({
                status: "completed",
                metadata: { step: 5 },
            });
        })
);

it.effect("bad dynamic delays stop the run, and never fire the next action", ({ expect }) =>
    Effect.gen(function* () {
        const ready = yield* provide();
        const runner = yield* ready.start();
        yield* ready.runtime.scheduler.start;
        yield* runner.start(
            workflow({
                ontology,
                parameters: { delay: s.integer() },
                steps: ({ sleep, parameters, applyAction }) => {
                    sleep(parameters.delay);
                    applyAction("close", { candidate: "ada", message: "bad" });
                },
            }),
            { id: "negative", parameters: { delay: -1 } }
        );
        yield* ready.wake;
        expect(yield* runner.state("negative")).toMatchObject({
            status: "failed",
            failure: "InvalidRequest",
        });
        expect(yield* ready.decision()).toBeUndefined();
    })
);

it.effect("a competing or expired worker cannot claim or finish a newer instruction", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, runtime } = yield* provide();
        const runner = yield* activateWorkflows({
            ir: ontology,
            identity: "staff",
            owner,
            backend: owner,
        }).pipe(Effect.provideService(Runtime, runtime));
        const { store } = runner;
        yield* runner.start(review("first"), input);
        const read = store.due;
        const [row] = yield* read;
        expect(row).toEqual({ id: input.id, version: 0 });
        const claims = yield* Effect.all([store.claim(row!), store.claim(row!)], {
            concurrency: "unbounded",
        });
        const first = claims.find((x) => x);
        expect(claims.filter(Boolean)).toHaveLength(1);
        const version = first!.run.version;
        expect(yield* store.claim({ id: input.id, version })).toBeUndefined();
        expect(yield* read).toEqual([]);
        yield* TestClock.adjust(60_000);
        const next = yield* store.claim({ id: input.id, version });
        expect(next?.run.version).toBe(version + 1);
        expect(yield* store.update({ ...first!.run, status: "failed", failure: "Timeout" })).toBe(false);
        expect(yield* store.state(input.id)).toMatchObject({ status: "running" });
        expect(
            yield* store.update({ ...next!.run, status: "completed", result: { clearance: "redacted" } })
        ).toBe(true);
        expect(yield* store.update({ ...next!.run, status: "failed" })).toBe(false);
        expect(yield* store.lookup(input.id)).toBeUndefined();
        const final = yield* store.state(input.id);
        expect(final).toMatchObject({ status: "completed", result: { clearance: "redacted" } });
        expect(final).not.toHaveProperty("values");
        expect(yield* store.definition(first!.run.revision)).toBeUndefined();
    })
);

it.effect("a full clock window cannot starve a wait woken by a domain write", ({ expect }) =>
    Effect.gen(function* () {
        const { start, approve, wake, runtime } = yield* provide();
        const runner = yield* start();
        yield* runtime.scheduler.start;
        yield* runner.start(review("waiting"), input);
        yield* wake;
        expect(yield* runner.state(input.id)).toMatchObject({ status: "waiting", metadata: { step: 1 } });
        const delay = workflow({
            ontology,
            parameters: {},
            steps: ({ sleep }) => {
                sleep(100_000);
            },
        });
        for (let i = 0; i < 36; i++) yield* runner.start(delay, { id: "timer" + i, parameters: {} });
        yield* approve();
        yield* wake;
        expect((yield* runner.state(input.id))?.metadata?.step).toBeGreaterThan(1);
        for (let i = 0; i < 4; i++) yield* wake;
        expect((yield* runner.state(input.id))?.status).toBe("completed");
        for (let i = 0; i < 36; i++) expect((yield* runner.state("timer" + i))?.status).toBe("sleeping");
    })
);

it.effect(
    "a temporal wait retains its exact row dependency through a restart and wakes only that run",
    ({ expect }) =>
        Effect.gen(function* () {
            const { host, slot } = yield* setup;
            const scope = yield* Scope.fork(yield* Effect.scope);
            const first = yield* Scope.provide(host(), scope);
            const old = yield* Scope.provide(first.start(), scope);
            yield* first.runtime.scheduler.start;
            for (const candidate of ["ada", "bea", "cora", "drew"])
                yield* old.start(review("yes"), { id: candidate, parameters: { candidate } });
            yield* first.wake;
            for (const id of ["ada", "bea", "cora", "drew"])
                expect((yield* old.state(id))?.status).toBe("waiting");
            yield* Scope.close(scope, Exit.void);
            const { owner, approve, application, start, wake, runtime, decision } = yield* host();
            let reads = 0;
            const active = yield* start({
                ...owner,
                execute: (requestDocument, requestSettings) => {
                    if (requestSettings?.coverage) return owner.execute(requestDocument, requestSettings);
                    return (() => {
                        const document = requestDocument;
                        const settings = requestSettings;
                        return queryData(owner, document, settings).pipe(
                            Effect.tap(() =>
                                Effect.sync(() => {
                                    if (
                                        document.select.some(
                                            (i) =>
                                                i.kind === "sub" &&
                                                i.value.query.from.source.objectType === "Clearance"
                                        )
                                    )
                                        reads++;
                                })
                            )
                        );
                    })().pipe(Effect.map((data) => ({ data })));
                },
            });
            yield* runtime.scheduler.start;
            yield* wake;
            yield* application("unrelated");
            yield* approve(100, "other");
            yield* wake;
            expect(reads).toBe(0);
            yield* approve(100, "bea");
            yield* wake;
            expect(reads).toBe(1);
            expect(slot.at).toBe(100);
            yield* TestClock.adjust(100);
            yield* wake;
            expect(reads).toBe(2);
            expect(yield* decision("bea")).toMatchObject({ message: "yes" });
            expect((yield* active.state("ada"))?.status).toBe("waiting");
            yield* approve(200, "bea");
            yield* wake;
            expect(reads).toBe(2);
        })
);

it.effect(
    "waiting retains the union of committed keys across claims and rolls back concurrent invalidations",
    ({ expect }) =>
        Effect.gen(function* () {
            const { owner, runtime, wake, approve } = yield* provide();
            const runner = yield* activateWorkflows({
                ir: ontology,
                identity: "staff",
                owner,
                backend: owner,
            }).pipe(Effect.provideService(Runtime, runtime));
            const { store } = runner;
            const any = workflow({
                ontology,
                parameters: { candidate: s.string() },
                steps: ({ waitFor, query }) => {
                    waitFor(
                        query
                            .from({ c: "Clearance" })
                            .where(({ c }) => eq(c.verified, true))
                            .select(({ c }) => ({ id: c.id }))
                    );
                },
            });
            const current = store.lookup(input.id);
            yield* runtime.scheduler.start;
            yield* runner.start(any, input);
            yield* wake;
            yield* approve(1, "a");
            yield* approve(2, "a");
            yield* approve(3, "b");
            expect(yield* runner.state(input.id)).not.toHaveProperty("writes");
            const first = (yield* store.claim({ id: input.id, version: Number((yield* current)?.version) }))!;
            const a = { objectType: "Clearance", key: "report-a" };
            const b = { objectType: "Clearance", key: "report-b" };
            expect(first.claimed).toEqual([a, b]);
            yield* approve(4, "c");
            const c = { objectType: "Clearance", key: "report-c" };
            expect(yield* store.writes(first.run, first.claimed)).toEqual([a, b, c]);
            expect(
                yield* Effect.isFailure(
                    runtime.tables.withTransaction(
                        approve(5, "rolledBack").pipe(Effect.andThen(Effect.fail("undo")))
                    )
                )
            ).toBe(true);
            yield* store.update({ ...first.run, status: "waiting", deadline: undefined });
            const second = (yield* store.claim({ id: input.id, version: first.run.version }))!;
            expect(second.claimed).toEqual([c]);
            yield* TestClock.adjust(60000);
            const interrupted = (yield* store.claim({ id: input.id, version: second.run.version }))!;
            expect(interrupted.claimed).toBeNull();
            expect(yield* store.update({ ...second.run, status: "completed" })).toBe(false);
        })
);

const provider = s.ontology({
    id: "external-job",
    functions: {
        lookup: s.functionSignature({
            parameters: { candidate: s.string() },
            returnType: s.struct({ reference: s.string() }),
        }),
    },
});
const withCall = workflow({
    ontology: provider,
    parameters: { candidate: s.string() },
    steps: ({ call, parameters, sleep }) => {
        const value = call("lookup", parameters);
        sleep(100);
        return { ref: value.reference };
    },
});
const callHost = Effect.gen(function* () {
    const { open } = yield* fixture();
    return Effect.fnUntraced(function* (execute: OntologyBackendService["executeFunction"], version = "one") {
        const runtime = yield* open;
        const owner = yield* makeOwnedBackend({ ir: provider }).pipe(Effect.provideService(Runtime, runtime));
        const runner = yield* activateWorkflows({
            ir: provider,
            identity: "jobs",
            owner,
            functions: { lookup: { external: "provider", version } },
            forUser: (user) => ({
                backend: {
                    ...owner,
                    executeFunction: (name, args) =>
                        user === "alice" ? execute(name, args) : Effect.die("Unexpected execution identity."),
                },
            }),
        }).pipe(Effect.provideService(Runtime, runtime));
        yield* runtime.scheduler.start;
        return {
            launch: (program = withCall) =>
                runner.start(program, input).pipe(Effect.provideService(CurrentUser, "alice")),
            state: runner.state(input.id),
            wake: runtime.scheduler.wake,
        };
    });
});
it.effect(
    "a function result survives restart and later steps can consume it without repeating the call",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* callHost;
            const first = yield* Scope.fork(yield* Effect.scope);
            let calls = 0;
            const run = yield* Scope.provide(
                host((name, args) =>
                    Effect.sync(() => {
                        calls++;
                        expect(name).toBe("lookup");
                        expect(args).toEqual(input.parameters);
                        return { reference: "accepted" };
                    })
                ),
                first
            );
            yield* run.launch();
            yield* run.wake;
            expect(yield* run.state).toMatchObject({ status: "sleeping", metadata: { step: 1 } });
            yield* Scope.close(first, Exit.void);
            const restarted = yield* host(() => Effect.die("Repeated a completed function."), "two");
            yield* TestClock.adjust(100);
            yield* restarted.wake;
            expect(yield* restarted.state).toMatchObject({
                status: "completed",
                result: { ref: "accepted" },
            });
            expect(calls).toBe(1);
        })
);
it.effect(
    "a crash with a function in flight cannot replay it, even against an owner with action receipts",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* callHost;
            const first = yield* Scope.fork(yield* Effect.scope);
            const sent = yield* Deferred.make<void>();
            const run = yield* Scope.provide(
                host(() => Effect.andThen(Deferred.succeed(sent, undefined), Effect.never)),
                first
            );
            yield* run.launch();
            yield* run.wake.pipe(Effect.forkIn(first));
            yield* Deferred.await(sent);
            yield* Scope.close(first, Exit.void);
            const restarted = yield* host(() => Effect.die("Repeated an unconfirmed external effect."));
            yield* TestClock.adjust(60_000);
            yield* restarted.wake;
            expect(yield* restarted.state).toMatchObject({
                status: "uncertain",
                metadata: { step: 0 },
                failure: "Unconfirmed",
            });
        })
);
it.effect(
    "a sleeping run refuses to dispatch against a replacement function with the same signature",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* callHost;
            const first = yield* Scope.fork(yield* Effect.scope);
            const run = yield* Scope.provide(
                host(() => Effect.die("Function ran early.")),
                first
            );
            yield* run.launch(
                workflow({
                    ontology: provider,
                    parameters: { candidate: s.string() },
                    steps: ({ call, parameters, sleep }) => {
                        sleep(100);
                        call("lookup", parameters);
                    },
                })
            );
            yield* run.wake;
            expect(yield* run.state).toMatchObject({ status: "sleeping" });
            yield* Scope.close(first, Exit.void);
            const restarted = yield* host(() => Effect.die("Dispatched to a new provider."), "two");
            yield* TestClock.adjust(100);
            yield* restarted.wake;
            expect(yield* restarted.state).toMatchObject({ status: "failed", failure: "ContractChanged" });
        })
);
it.effect.each(["timeout", "malformed", "rejected"] as const)(
    "function dispatch treats a %s response conservatively",
    (mode, { expect }) =>
        Effect.gen(function* () {
            const host = yield* callHost;
            let calls = 0;
            const run = yield* host(() =>
                Effect.gen(function* () {
                    calls++;
                    if (mode === "malformed") return { reference: "ok", secret: "never persist" };
                    if (mode === "rejected" && calls === 2) return { reference: "ok" };
                    return yield* unavailable(mode === "rejected" ? "not-committed" : "unknown");
                })
            );
            yield* run.launch();
            yield* run.wake;
            expect(yield* run.state).toMatchObject({
                status: mode === "rejected" ? "retrying" : "uncertain",
            });
            yield* TestClock.adjust(1000);
            yield* run.wake;
            expect(calls).toBe(mode === "rejected" ? 2 : 1);
            expect(yield* run.state).toMatchObject({
                status: mode === "rejected" ? "sleeping" : "uncertain",
            });
        })
);

it.effect("the wake belongs to one continuation and retirement uses the owner's commit", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, runtime } = yield* provide();
        const event = { id: s.string(), status: s.string(), delivery: s.optional(s.string()) };
        const jobs = yield* makeOwnedBackend({
            ir: s.ontology({
                id: "jobs",
                actionTypes: ({ createObject, objectReference }) => ({
                    accepted: s.actionType({
                        parameters: event,
                        program: ({ id, status, delivery }) => [
                            createObject("Job", { id, status, wake: subscribe(delivery) }),
                        ],
                    }),
                    changed: s.actionType({
                        parameters: { ...event, id: objectReference("Job") },
                        program: ({ id, status, delivery }) => [
                            updateObject(id, { status, wake: continueDelivery(delivery) }),
                        ],
                    }),
                }),
                objectTypes: {
                    Job: s.objectType({
                        primaryKey: "id",
                        properties: {
                            id: s.string(),
                            wake: s.optional(s.subscription()),
                            status: s.string(),
                        },
                    }),
                },
            }),
            namespace: "job-history",
            history: { maxCommits: 0 },
        }).pipe(Effect.provideService(Runtime, runtime));
        const { storage } = jobs;
        const runner = yield* activateWorkflows(
            { ir: ontology, identity: "handoff", owner, backend: owner },
            {
                retired: false,
                owner: { backend: jobs, objectType: "Job", property: "wake" },
                receive: (kind, { id, status, delivery }, operation) =>
                    deliverPrivate(jobs, {
                        id: operation ?? crypto.randomUUID(),
                        name: kind,
                        parameters: { id, status, delivery: delivery ?? null },
                    }),
            }
        ).pipe(Effect.provideService(Runtime, runtime));
        const { store } = runner;
        yield* runtime.scheduler.start;
        yield* runner.start(review("first"), input);
        const row = storage.read((tx) => tx.get("Job", input.id));
        const active = (yield* row)!;
        expect(active.wake).toMatchObject({ subscriptionId: expect.any(String) });
        expect(yield* store.due).toEqual([{ id: input.id, version: 0 }]);
        const copy = yield* Effect.result(
            storage.transaction((tx) => tx.put("Job", { ...active, id: "copy" }))
        );
        expect(copy._tag).toBe("Failure");
        const remove = storage.transaction((tx) => tx.delete("Job", input.id));
        yield* Effect.result(
            runtime.tables.withTransaction(remove.pipe(Effect.andThen(Effect.fail("abort"))))
        );
        expect(yield* row).toEqual(active);
        expect(yield* store.due).toHaveLength(1);
        yield* runtime.scheduler.wake;
        const next = (yield* row)!;
        expect(next.wake).not.toEqual(active.wake);
        expect(next.status).toBe("waiting");
        const replace = yield* Effect.result(
            storage.transaction((tx) => tx.put("Job", { ...next, wake: active.wake }))
        );
        expect(replace._tag).toBe("Failure");
        yield* remove;
        yield* TestClock.adjust(100000);
        expect(yield* store.due).toHaveLength(0);
        expect(yield* row).toBeUndefined();
    })
);

it.effect(
    "activation can reclaim a read but cannot shorten the lease after a dispatch marker",
    ({ expect }) =>
        Effect.gen(function* () {
            const { owner, runtime } = yield* provide();
            const runner = yield* activateWorkflows({
                ir: ontology,
                identity: "staff",
                owner,
                backend: owner,
            }).pipe(Effect.provideService(Runtime, runtime));
            const { store } = runner;
            yield* runner.start(review("first"), input);
            const first = (yield* store.claim((yield* store.due)[0]!))!;
            expect(yield* store.due).toEqual([]);
            yield* store.recover;
            const next = (yield* store.claim((yield* store.due)[0]!))!;
            expect(next.run.version).toBeGreaterThan(first.run.version);
            expect(next.run.started).toBe(first.run.started);
            const dispatch = { id: "test", at: 0, signature: "action", windowMs: 0 };
            expect(yield* store.update({ ...first.run, dispatch })).toBe(false);
            expect(yield* store.update({ ...next.run, dispatch })).toBe(true);
            yield* store.recover;
            expect(yield* store.due).toEqual([]);
            expect(yield* store.state(input.id)).toMatchObject({ status: "running", deadline: 60_000 });
        })
);

it.effect(
    "a delivery consumes the current wake once, and a stale delivery cannot borrow a new wake",
    ({ expect }) =>
        Effect.gen(function* () {
            const { host, calls } = yield* setup;
            const active = yield* host();
            const runner = yield* active.start();
            yield* runner.start(review("ready"), input);
            const read = runner.store.lookup(input.id);
            const pending = yield* read;
            const id = pending!.subscriptionId;
            const attempt = (key: string) => runner.store.deliver(input.id, Number(pending!.version), key);
            yield* attempt("unrelated");
            expect(yield* read).toEqual(pending);
            expect(calls()).toBe(0);
            yield* Effect.all([attempt(id), attempt(id)], { concurrency: 2 });
            expect(calls()).toBe(1);
            const advanced = yield* read;
            expect(advanced?.checkpoint).toMatchObject({ metadata: { step: 1 }, status: "pending" });
            expect(advanced!.subscriptionId).not.toEqual(pending!.subscriptionId);
            yield* attempt(id);
            yield* runner.store.deliver(input.id, Number(advanced!.version), id);
            expect(yield* read).toEqual(advanced);
            yield* active.runtime.scheduler.start;
            yield* active.wake;
            expect((yield* read)?.checkpoint).toMatchObject({ metadata: { step: 1 }, status: "waiting" });
            expect(calls()).toBe(1);
        })
);

it.effect(
    "transferring a wake to module state preserves the exact handle and deletion retires the lease",
    ({ expect }) =>
        Effect.gen(function* () {
            const { open } = yield* fixture();
            const runtime = yield* open;
            yield* Effect.gen(function* () {
                const scope = workflowScope("external-owner", ontology);
                const definition = {
                    handlers: compileWorkflow(ontology, review("received")),
                    contract: "v1",
                };
                const prior = yield* Effect.scoped(
                    Effect.gen(function* () {
                        const old = yield* workflowStore(scope);
                        yield* old.add(
                            "v1",
                            definition,
                            "first",
                            "input",
                            { actionType: "reserve", parameters: input.parameters, metadata: { step: 0 } },
                            undefined,
                            "alice",
                            12345
                        );
                        const row = yield* old.lookup("first");
                        return { subscriptionId: row!.subscriptionId };
                    })
                );
                expect(prior.subscriptionId).toBeTruthy();
                const schema = s.ontology({
                    id: "letters",
                    actionTypes: ({ createObject, objectReference }) => ({
                        progress: s.actionType({
                            parameters: {
                                id: objectReference("Letter"),
                                status: s.string(),
                                delivery: s.optional(s.string()),
                            },
                            program: ({ id, status, delivery }) => [
                                updateObject(id, { status, ready: continueDelivery(delivery) }),
                            ],
                        }),
                        accept: s.actionType({
                            parameters: { id: s.string(), status: s.string(), delivery: s.string() },
                            program: ({ id, status, delivery }) => [
                                createObject("Letter", { id, status, ready: subscribe(delivery) }),
                            ],
                        }),
                    }),
                    objectTypes: {
                        Letter: s.objectType({
                            primaryKey: "id",
                            properties: {
                                id: s.string(),
                                ready: s.optional(s.subscription()),
                                status: s.string(),
                            },
                        }),
                    },
                });
                const install = Effect.gen(function* () {
                    const backend = yield* (yield* deploy(buildModule({ ontology: schema }), {
                        namespace: "letters",
                    })).open;
                    const store = yield* workflowStore(
                        scope,
                        (kind, { id, status, delivery }, operation) =>
                            deliverPrivate(backend, {
                                id: operation ?? crypto.randomUUID(),
                                name: kind === "accepted" ? "accept" : "progress",
                                parameters: { id, status, delivery: delivery ?? null },
                            }),
                        undefined,
                        { backend, objectType: "Letter", property: "ready" }
                    );
                    const read = backend.storage.read((tx) => tx.get("Letter", "first"));
                    return { backend, store, read };
                });
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const { store, read } = yield* install;
                        expect(yield* read).toEqual({ id: "first", ready: prior, status: "pending" });
                        expect((yield* store.lookup("first"))?.subscriptionId).toBe(prior.subscriptionId);
                        expect(yield* hasOntologyStorage(runtime.tables, "workflow-" + store.partition)).toBe(
                            false
                        );
                        expect(yield* store.state("first")).toMatchObject({ deadline: 12345 });
                    })
                );
                yield* TestClock.adjust(12345);
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const { backend, store, read } = yield* install;
                        const claim = yield* store.claim({ id: "first", version: 0 }, prior.subscriptionId);
                        expect(claim?.run.metadata?.step).toBe(0);
                        const check = store.check!("first", claim!.run.lease);
                        // An external action authorizes on a read snapshot. A local
                        // mutation checks the same lease under its writer lock.
                        yield* backend.storage.read(() => check);
                        yield* backend.storage.transaction(() => check);
                        // A queue-only claim leaves the owner's subscription
                        // alone. The original delivery still cannot be replayed.
                        expect(yield* read).toEqual({ id: "first", ready: prior, status: "pending" });
                        expect(
                            yield* store.claim({ id: "first", version: 0 }, prior.subscriptionId)
                        ).toBeUndefined();
                        const drop = backend.storage.transaction((tx) => tx.delete("Letter", "first"));
                        const rollback = yield* Effect.result(
                            backend.storage.transaction((tx) =>
                                tx.delete("Letter", "first").pipe(Effect.andThen(Effect.fail("rollback")))
                            )
                        );
                        expect(rollback._tag).toBe("Failure");
                        expect(yield* store.state("first")).toMatchObject({ status: "running" });
                        yield* drop;
                        expect(yield* Effect.isFailure(backend.storage.read(() => check))).toBe(true);
                        expect(yield* Effect.isFailure(backend.storage.transaction(() => check))).toBe(true);
                        expect(yield* store.state("first")).toBeUndefined();
                        expect(yield* store.definition("v1")).toBeUndefined();
                        expect(yield* store.update({ ...claim!.run, status: "completed" })).toBe(false);
                        expect(yield* read).toBeUndefined();
                        // Reusing the owner's key and version must never give a
                        // delayed response from the previous execution a new lease.
                        yield* store.add(
                            "v1",
                            definition,
                            "first",
                            "again",
                            { actionType: "reserve", parameters: input.parameters, metadata: { step: 0 } },
                            undefined,
                            "bob"
                        );
                        const pending = (yield* store.lookup("first"))!;
                        const second = yield* store.claim(
                            { id: "first", version: 0 },
                            pending.subscriptionId
                        );
                        expect(second!.run.version).toBe(claim!.run.version);
                        expect(second!.run.lease).not.toBe(claim!.run.lease);
                        expect(yield* Effect.isFailure(backend.storage.read(() => check))).toBe(true);
                        expect(yield* store.update({ ...claim!.run, status: "failed" })).toBe(false);
                        // Dispatch has observable progress even if the worker
                        // never returns. Its durable marker precedes the call.
                        expect(
                            yield* store.update({
                                ...second!.run,
                                attempt: 1,
                                attempts: 1,
                                dispatch: { id: "remote", signature: "send", at: 12345, windowMs: 0 },
                            })
                        ).toBe(true);
                        expect((yield* read)?.status).toBe("running");
                        const secondLease = second!.run.lease!;
                        const beforeExpiry = store.check!("first", secondLease);
                        yield* backend.storage.read(() => beforeExpiry);
                        yield* TestClock.adjust(60_000);
                        const replacement = yield* store.claim(
                            { id: "first", version: second!.run.version },
                            secondLease
                        );
                        expect(replacement!.run.lease).not.toBe(secondLease);
                        expect((yield* read)?.ready).toEqual({ subscriptionId: replacement!.run.lease });
                        expect(yield* Effect.isFailure(backend.storage.read(() => beforeExpiry))).toBe(true);
                        expect(yield* store.update({ ...second!.run, status: "completed" })).toBe(false);
                        expect(yield* store.update({ ...replacement!.run, status: "completed" })).toBe(true);
                        expect(yield* read).toMatchObject({ id: "first", status: "completed" });
                        expect((yield* read)?.ready).toBeUndefined();
                        expect(yield* store.state("first")).toBeUndefined();
                        expect(yield* store.lookup("first")).toBeUndefined();
                        expect(yield* store.definition("v1")).toBeUndefined();
                    })
                );
                const { store } = yield* install;
                expect(store.hasPending).toBe(false);
                yield* TestClock.adjust(60_000);
                expect(yield* store.due).toEqual([]);
            }).pipe(Effect.provideService(Runtime, runtime));
        })
);

it.effect(
    "an opt-in batch obeys the transport budget and replays its frozen requests against the original receipts",
    ({ expect }) =>
        Effect.gen(function* () {
            const { host } = yield* setup;
            const scope = yield* Scope.fork(yield* Effect.scope);
            const first = yield* Scope.provide(host(), scope);
            for (const id of ["a", "b", "c", "d"]) yield* first.application(id);
            let active = 0,
                maximum = 0;
            const ids = new Map<string, string>();
            const deliveries: string[] = [];
            let lose = true;
            const wrap = (owner: OntologyBackendService) => ({
                ...owner,
                requestBudget: requestBudget(2),
                applyAction: (req: ActionRequest) =>
                    Effect.gen(function* () {
                        const key = String(req.parameters.application);
                        active++;
                        maximum = Math.max(maximum, active);
                        deliveries.push(key);
                        if (ids.has(key)) expect(req.id).toBe(ids.get(key));
                        ids.set(key, req.id);
                        yield* Effect.yieldNow;
                        const receipt = yield* owner.applyAction(req);
                        active--;
                        if (lose && key === "b") {
                            lose = false;
                            return yield* unavailable();
                        }
                        return receipt;
                    }),
            });
            const live = yield* Scope.provide(first.start(wrap(first.owner)), scope);
            yield* first.runtime.scheduler.start;
            const batch = workflow({
                ontology,
                parameters: { candidate: s.string() },
                steps: ({ query, forEach, applyAction, parameters }) => {
                    const rows = query.from({ a: "Application" }).select(({ a }) => ({ id: a.id }));
                    forEach(
                        rows,
                        (row) =>
                            applyAction("credit", { application: row.id, clearance: parameters.candidate }),
                        { concurrency: 4 }
                    );
                },
            });
            yield* live.start(batch, input);
            yield* first.wake;
            expect((yield* live.state(input.id))?.status).toBe("retrying");
            expect(maximum).toBe(2);
            expect(deliveries).toHaveLength(4);
            yield* Scope.close(scope, Exit.void);
            const cold = yield* host();
            const resumed = yield* cold.start(wrap(cold.owner));
            yield* cold.runtime.scheduler.start;
            yield* cold.application("late");
            yield* TestClock.adjust(1_000);
            yield* cold.wake;
            expect((yield* resumed.state(input.id))?.status).toBe("completed");
            expect(new Set(ids.values()).size).toBe(4);
            expect(maximum).toBe(2);
            for (const id of ["a", "b", "c", "d"])
                expect(yield* cold.check(id)).toMatchObject({ clearance: "ada" });
            expect(yield* cold.check("late")).toBeUndefined();
        })
);

it.effect("a domain rejection publishes only its static code and skips the join", ({ expect }) =>
    Effect.gen(function* () {
        const { host } = yield* setup;
        const instance = yield* host();
        const live = yield* instance.start();
        yield* instance.runtime.scheduler.start;
        const program = workflow({
            ontology,
            parameters: { candidate: s.string() },
            steps: ({ parameters, caseWhen, fail, applyAction }) => {
                caseWhen({ when: eq(parameters.candidate, "ada"), then: () => fail("Ineligible") });
                applyAction("close", { candidate: parameters.candidate, message: "done" });
            },
        });
        yield* live.start(program, input);
        yield* instance.wake;
        const rejected = yield* live.state(input.id);
        expect(rejected).toMatchObject({
            status: "failed",
            failure: "ValidationFailed",
            errorCode: "Ineligible",
        });
        expect(JSON.stringify(rejected)).not.toContain(JSON.stringify(input.parameters.candidate));
        expect(yield* instance.decision()).toBeUndefined();
        yield* live.start(program, { id: "other", parameters: { candidate: "bob" } });
        yield* instance.wake;
        expect((yield* live.state("other"))?.status).toBe("completed");
        expect(yield* instance.decision("bob")).toMatchObject({ message: "done" });
    })
);

it.effect(
    "saved projections and aggregates survive a restart and list iteration ignores later rows",
    ({ expect }) =>
        Effect.gen(function* () {
            const { host } = yield* setup;
            const scope = yield* Scope.fork(yield* Effect.scope);
            const first = yield* Scope.provide(host(), scope);
            const live = yield* Scope.provide(first.start(), scope);
            yield* first.runtime.scheduler.start;
            for (const id of ["a", "b"]) yield* first.application(id);
            const plan = workflow({
                ontology,
                parameters: { candidate: s.string() },
                steps: ({ query, parameters, snapshot, waitFor, forEach, applyAction }) => {
                    const applications = query
                        .from({ a: "Application" })
                        .where(({ a }) => eq(a.candidate, parameters.candidate));
                    const total = snapshot(applications.aggregate(() => ({ count: count() })));
                    const selected = snapshot(applications.select(({ a }) => ({ id: a.id })));
                    const example = snapshot(
                        applications
                            .where(({ a }) => eq(a.id, "a"))
                            .select(({ a }) => ({ id: a.id }))
                            .first()
                    );
                    waitFor({ afterMs: 30 });
                    const ids = map({ a: selected }, ({ a }) => a.id);
                    forEach(ids, (application) => {
                        const clearance = applyAction("request", { candidate: application });
                        applyAction("credit", { application, clearance });
                    });
                    return { total: total.count, example };
                },
            });
            yield* live.start(plan, input);
            yield* first.wake;
            expect(yield* live.state(input.id)).toMatchObject({ status: "sleeping" });
            yield* Scope.close(scope, Exit.void);
            const fresh = yield* host();
            const recovered = yield* fresh.start();
            yield* fresh.runtime.scheduler.start;
            yield* fresh.application("late");
            yield* TestClock.adjust(30);
            yield* fresh.wake;
            expect(yield* recovered.state(input.id)).toMatchObject({
                status: "completed",
                result: { total: 2, example: { id: "a" } },
            });
            expect(yield* fresh.check("a")).toMatchObject({ clearance: "report-a" });
            expect(yield* fresh.check("b")).toMatchObject({ clearance: "report-b" });
            expect(yield* fresh.check("late")).toBeUndefined();
        })
);

it.effect("empty first reads can cross a wait and an absolute deadline races a query", ({ expect }) =>
    Effect.gen(function* () {
        const active = yield* provide();
        const runner = yield* active.start();
        yield* active.runtime.scheduler.start;
        const plan = workflow({
            ontology,
            parameters: { until: s.timestamp() },
            steps: ({ query, snapshot, parameters, waitFor, applyAction }) => {
                const rows = query.from({ a: "Application" }).select(({ a }) => ({ id: a.id }));
                const first = snapshot(rows.first());
                waitFor(rows, {
                    until: parameters.until,
                    onTimeout: () => {
                        applyAction("close", { candidate: "ada", message: "expired" });
                    },
                });
                return { first };
            },
        });
        yield* runner.start(plan, {
            id: "empty",
            parameters: { until: Temporal.Instant.fromEpochNanoseconds(12_500_000n) },
        });
        yield* active.wake;
        expect(yield* runner.state("empty")).toMatchObject({ status: "waiting", deadline: 13 });
        yield* TestClock.adjust(12);
        yield* active.wake;
        expect(yield* active.decision()).toBeUndefined();
        yield* TestClock.adjust(1);
        yield* active.wake;
        expect(yield* active.decision()).toMatchObject({ message: "expired" });
        expect(yield* runner.state("empty")).toMatchObject({ status: "completed", result: {} });
    })
);
