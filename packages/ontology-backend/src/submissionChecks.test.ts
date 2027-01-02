import { schema as s } from "@party-stack/ontology-spec";
import { eq, gt, literal, lt, lte, now, uuid } from "@party-stack/ontology-spec/expression";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test, vi } from "vitest";
import { executeAction } from "./actions.js";
import { ownedFixture } from "./testing.js";

test("partial validation defers only unresolved checks and apply rejects before entering the action", async () => {
    const ir = s.ontology({
        objectTypes: {},
        actionTypes: {
            book: s.actionType({
                parameters: { from: s.integer(), to: s.integer() },
                checks: [
                    {
                        test: ({ from, to }) => lt(from, to),
                        path: ["to"],
                        code: "Order",
                        message: "End after start.",
                    },
                    { test: ({ to }) => lte(to, 10), path: ["to"], code: "Late", message: "End by 10." },
                ],
            }),
        },
    });
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                let calls = 0;
                const backend = yield* ownedFixture({
                    ir,
                    namespace: "booking",
                    tables: yield* Memory.make(),
                    mutators: {
                        book: () =>
                            Effect.sync(() => {
                                calls++;
                            }),
                    },
                });
                const validate = backend.validateAction!;
                expect(yield* validate("book", { to: 12 }, { knownParameters: ["to"] })).toMatchObject({
                    certain: true,
                    value: { kind: "err", value: [{ code: "Late" }] },
                });
                const parameters = { from: 12, to: 11 };
                const issues = [
                    { message: "End after start.", path: ["to"], code: "Order" },
                    { message: "End by 10.", path: ["to"], code: "Late" },
                ];
                expect(yield* validate("book", parameters)).toMatchObject({
                    certain: true,
                    value: { kind: "err", value: issues },
                });
                expect(
                    yield* Effect.result(backend.applyAction({ id: "bad", name: "book", parameters }))
                ).toMatchObject({ _tag: "Failure", failure: { kind: "ValidationFailed", issues } });
                expect(calls).toBe(0);
                yield* backend.applyAction({ id: "ok", name: "book", parameters: { from: 4, to: 6 } });
                expect(calls).toBe(1);
            })
        )
    );
});

test("preflight defers missing defaults and the handler receives the checked values once", async () => {
    const ir = s.ontology({
        objectTypes: {},
        actionTypes: {
            reserve: s.actionType({
                parameters: {
                    token: { type: s.string(), defaultValue: uuid() },
                    at: { type: s.timestamp(), defaultValue: now() },
                    size: { type: s.integer(), defaultValue: literal(3) },
                    capacity: s.integer(),
                },
                checks: [
                    { test: ({ size, capacity }) => lte(size, capacity), code: "Capacity" },
                    { test: ({ capacity }) => gt(capacity, 0), code: "Positive" },
                    { test: ({ token }) => eq(token, "a0d40000-0000-4000-8000-000000000000"), code: "Token" },
                ],
            }),
        },
    });
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const seen: Record<string, unknown>[] = [];
                const backend = yield* ownedFixture({
                    ir,
                    namespace: "reservations",
                    tables: yield* Memory.make(),
                    mutators: {
                        reserve: (tx, request) =>
                            executeAction({ ir, tx, request }).pipe(
                                Effect.tap(({ parameters }) => Effect.sync(() => seen.push(parameters))),
                                Effect.asVoid
                            ),
                    },
                });
                const validate = backend.validateAction!;
                const token = "a0d40000-0000-4000-8000-000000000000";
                const random = vi.spyOn(crypto, "randomUUID").mockReturnValue(token);
                try {
                    expect(yield* validate("reserve", { capacity: 4 })).toEqual({ certain: false });
                    expect(
                        yield* validate("reserve", { capacity: 0 }, { knownParameters: ["capacity", "size"] })
                    ).toMatchObject({ certain: true, value: { kind: "err", value: [{ code: "Positive" }] } });
                    expect(random).not.toHaveBeenCalled();
                    const request = { name: "reserve", id: "ok", parameters: { capacity: 4 } };
                    yield* backend.applyAction(request);
                    yield* backend.applyAction(request);
                    expect(random).toHaveBeenCalledTimes(1);
                    expect(seen).toEqual([{ token, size: 3, capacity: 4, at: expect.any(Temporal.Instant) }]);
                    expect(
                        yield* Effect.result(
                            backend.applyAction({
                                name: "reserve",
                                id: "small",
                                parameters: { capacity: 2 },
                            })
                        )
                    ).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: "ValidationFailed", issues: [{ code: "Capacity" }] },
                    });
                    expect(seen).toHaveLength(1);
                } finally {
                    random.mockRestore();
                }
            })
        )
    );
});

test("a default must satisfy its value checks before the action runs", async () => {
    const ir = s.ontology({
        objectTypes: {},
        actionTypes: {
            order: s.actionType({
                parameters: {
                    count: {
                        type: s.integer({ checks: [{ test: (value) => gt(value, 0), code: "Count" }] }),
                        defaultValue: literal(0),
                    },
                },
            }),
        },
    });
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* ownedFixture({
                    ir,
                    namespace: "orders",
                    tables: yield* Memory.make(),
                    mutators: { order: () => Effect.die("Invalid default reached handler") },
                });
                expect(
                    yield* Effect.result(backend.applyAction({ name: "order", id: "zero", parameters: {} }))
                ).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "ValidationFailed", issues: [{ code: "Count", path: ["count"] }] },
                });
            })
        )
    );
});
