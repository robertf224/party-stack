import { schema as s } from "@party-stack/ontology-spec";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { makeDuckDbBackend, type DuckDbBackendOptions } from "./index.js";

const ir = s.ontology({
    id: "telemetry",
    objectTypes: { Event: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
    actionTypes: {
        record: s.actionType({ parameters: { id: s.string() } }),
        archive: s.actionType({ parameters: { id: s.string() } }),
    },
});
const options: DuckDbBackendOptions = {
    ir,
    tables: { Event: { relation: "events" } },
    executor: { execute: () => Effect.die("Reading a table cannot provide the action implementation.") },
};
const request = { id: "request1", name: "record", parameters: { id: "row1" } };

test("a relation alone grants no mutation capabilities", async () => {
    const reader = makeDuckDbBackend(options);
    expect(reader.actionCapabilities).toEqual([]);
    await expect(Effect.runPromise(Effect.flip(reader.applyAction(request)))).resolves.toMatchObject({
        kind: "NotImplemented",
        actionOutcome: "not-committed",
    });
});

test("only explicit per-action bindings accept writes and advertise their retry semantics", async () => {
    const received: unknown[] = [];
    const writer = makeDuckDbBackend({
        ...options,
        action: (name) =>
            name === "record"
                ? {
                      supportsIdempotency: false,
                      apply: (action) =>
                          Effect.sync(() => {
                              received.push(action);
                              return { operationId: action.id, outcome: "committed" as const };
                          }),
                  }
                : undefined,
    });
    expect(writer.actionCapabilities).toEqual([
        { name: "record", supportsIdempotency: false, validate: false, resolveParameters: false },
    ]);
    expect(writer.supportsIdempotency).toBe(false);
    await expect(Effect.runPromise(writer.applyAction(request))).resolves.toEqual({
        operationId: request.id,
        outcome: "committed",
    });
    await expect(
        Effect.runPromise(Effect.flip(writer.applyAction({ ...request, name: "archive" })))
    ).resolves.toMatchObject({
        kind: "NotImplemented",
        actionOutcome: "not-committed",
    });
    expect(received).toEqual([{ id: request.id, parameters: request.parameters }]);
});
