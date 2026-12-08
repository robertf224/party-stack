import { o, type OntologyIR } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vitest";
import { makeMetadataBackend, pull } from "./meta.js";
import { makeOwnedBackend } from "./owned.js";
import { makeOntologyBackend } from "./query.js";
import { BackendError, type GenerateHandler } from "./index.js";
import type { GenerateRequest } from "@party-stack/ontology-spec/models";

const ir: OntologyIR = {
    types: [],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    models: [
        { name: "reader", displayName: "Reader", inputMediaTypes: ["image/jpeg"] },
        { name: "writer", displayName: "Writer" },
    ],
};
const field = (name: string, type: Parameters<typeof o.optional>[0]["type"]) => ({
    name,
    displayName: name,
    type,
});
const visit = o.struct({
    fields: [
        field("patient", o.optional({ type: o.string({}) })),
        field("date", o.optional({ type: o.date({}) })),
        field("pain", o.optional({ type: o.integer({}) })),
    ],
});
const page = { id: "page-1", type: "image/jpeg" };
const read = (output?: GenerateRequest["output"]): GenerateRequest => ({
    model: "reader",
    instructions: "Read the visit form.",
    messages: [
        {
            role: "user",
            content: [
                { kind: "attachment", attachment: page },
                { kind: "text", text: "Fill these fields." },
            ],
        },
    ],
    ...(output && { output }),
});
const inputs = [{ attachment: page, blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }) }];

const owned = (models: Record<string, GenerateHandler>) =>
    Effect.gen(function* () {
        return yield* makeOwnedBackend({
            namespace: "models",
            ir,
            tables: yield* Memory.make(),
            mutators: {},
            models,
            maintenance: false,
        });
    });

test("an owned model's typed output is decoded, keeping what it can", async () => {
    const seen: { request?: GenerateRequest; bytes?: number } = {};
    const result = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* owned({
                    reader: (request, inputs) =>
                        Effect.sync(() => {
                            seen.request = request;
                            seen.bytes = inputs[0]!.blob.size;
                            return {
                                output: '```json\n{"patient":"Ada","date":"2026-03-04","pain":"severe"}\n```',
                                usage: { inputTokens: 10, outputTokens: 5 },
                            };
                        }),
                });
                return yield* backend.generate!(read(visit), inputs);
            })
        )
    );
    expect(seen).toMatchObject({ request: { model: "reader" }, bytes: 3 });
    expect(result.value).toEqual({ patient: "Ada", date: Temporal.PlainDate.from("2026-03-04") });
    expect(result.issues).toEqual([{ message: "Expected a whole number.", path: ["pain"], code: "invalid" }]);
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
});

test("text output is returned as written", async () => {
    const result = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* owned({ writer: () => Effect.succeed({ output: "Hello." }) });
                return yield* backend.generate!(
                    {
                        model: "writer",
                        messages: [{ role: "user", content: [{ kind: "text", text: "Hi" }] }],
                    },
                    []
                );
            })
        )
    );
    expect(result).toEqual({ value: "Hello.", issues: [] });
});

test("requests are checked before a handler runs, and output that doesn't fit fails without its content", async () => {
    let calls = 0;
    const run = (request: GenerateRequest, given = inputs, output = '{"patient":"Ada"}') =>
        Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const backend = yield* owned({
                        reader: () =>
                            Effect.sync(() => {
                                calls++;
                                return { output };
                            }),
                    });
                    return yield* backend.generate!(request, given);
                })
            ).pipe(Effect.flip)
        );
    expect(await run({ ...read(), model: "missing" })).toMatchObject({ kind: "InvalidRequest" });
    expect(await run(read(), [])).toMatchObject({
        kind: "InvalidRequest",
        message: "An attachment part has no bytes.",
    });
    expect(await run(read(o.attachment({})))).toMatchObject({ kind: "InvalidRequest" });
    expect(calls).toBe(0);
    expect(await run(read(visit), inputs, "Sorry, I can't read this.")).toMatchObject({
        kind: "InvalidResponse",
        message: "The model's output isn't JSON.",
    });
    const mismatch = await run(read(visit), inputs, '["not a visit"]');
    expect(mismatch).toMatchObject({ kind: "ValidationFailed" });
    expect(JSON.stringify(mismatch)).not.toContain("not a visit");
});

test("a model without a handler fails NotImplemented", async () => {
    const error = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* owned({});
                return yield* backend.generate!(
                    {
                        model: "writer",
                        messages: [{ role: "user", content: [{ kind: "text", text: "Hi" }] }],
                    },
                    []
                );
            })
        ).pipe(Effect.flip)
    );
    expect(error).toMatchObject({ kind: "NotImplemented" });
});

test("a provider's generateOutput becomes a checked, decoded generate", async () => {
    const backend = makeOntologyBackend({
        ir,
        name: "provider",
        sourceId: "provider",
        supportsIdempotency: false,
        loadSubset: () => Effect.succeed({ rows: [], complete: true }),
        applyAction: () => Effect.die("unused"),
        executeFunction: () => Effect.die("unused"),
        generateOutput: () => Effect.succeed({ output: { pain: 3 } }),
    });
    expect(await Effect.runPromise(backend.generate!(read(visit), inputs))).toEqual({
        value: { pain: 3 },
        issues: [],
    });
    const failing = makeOntologyBackend({
        ir,
        name: "provider",
        sourceId: "provider",
        supportsIdempotency: false,
        loadSubset: () => Effect.succeed({ rows: [], complete: true }),
        applyAction: () => Effect.die("unused"),
        executeFunction: () => Effect.die("unused"),
        generateOutput: () =>
            Effect.fail(
                new BackendError({
                    operation: "generate",
                    kind: "RateLimited",
                    retryable: true,
                    message: "Slow down.",
                })
            ),
    });
    expect(await Effect.runPromise(Effect.flip(failing.generate!(read(visit), inputs)))).toMatchObject({
        kind: "RateLimited",
    });
});

test("models are pulled by name only, and a missing name is left out", async () => {
    const metadata = makeMetadataBackend(ir);
    expect((await Effect.runPromise(pull(metadata))).models).toBeUndefined();
    expect((await Effect.runPromise(pull(metadata, { modelNames: [] }))).models).toBeUndefined();
    const pulled = await Effect.runPromise(pull(metadata, { modelNames: ["reader", "absent"] }));
    expect(pulled.models).toEqual([
        { name: "reader", displayName: "Reader", inputMediaTypes: ["image/jpeg"] },
    ]);
});
