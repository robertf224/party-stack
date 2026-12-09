import { o, type OntologyIR } from "@party-stack/ontology-spec";
import { modelFunction } from "@party-stack/ontology-spec/models";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vitest";
import { makeMetadataBackend, pull } from "./meta.js";
import { makeOwnedBackend, type OwnedBackendOptions } from "./owned.js";
import { makeOntologyBackend } from "./query.js";

const ir: OntologyIR = {
    types: [],
    objectTypes: [
        {
            name: "Visit",
            displayName: "Visit",
            pluralDisplayName: "Visits",
            primaryKey: "id",
            properties: [{ name: "id", displayName: "ID", type: o.string({}) }],
        },
    ],
    linkTypes: [],
    actionTypes: [],
    functions: [
        modelFunction({ name: "reader", displayName: "Reader", inputMediaTypes: ["image/jpeg"] }),
        modelFunction({ name: "writer", displayName: "Writer" }),
        {
            name: "lookup",
            displayName: "Lookup",
            parameters: [{ name: "shape", displayName: "Shape", type: o.optional({ type: o.unknown({}) }) }],
            returnType: o.unknown({}),
            returnTypeArgument: "shape",
        },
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
const read = (output?: unknown) => ({
    instructions: "Read the visit form.",
    messages: [
        {
            role: "user",
            content: [
                { kind: "attachment", value: page },
                { kind: "text", value: "Fill these fields." },
            ],
        },
    ],
    ...(output !== undefined && { output }),
});
const uploads = [{ attachment: page, blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }) }];

const owned = (functions: OwnedBackendOptions["functions"]) =>
    Effect.gen(function* () {
        return yield* makeOwnedBackend({
            namespace: "models",
            ir,
            tables: yield* Memory.make(),
            mutators: {},
            functions,
        });
    });
const run = <A>(effect: Effect.Effect<A, unknown, never>) => Effect.runPromise(effect);

test("an owned model function's typed result is decoded keeping what it can, outside a transaction", async () => {
    let bytes = 0;
    let readError: unknown;
    const result = await run(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* owned({
                    reader: (tx, parameters, attachments) =>
                        Effect.gen(function* () {
                            const messages = parameters.messages as {
                                content: { kind: string; value: unknown }[];
                            }[];
                            const image = messages[0]!.content[0]!.value as typeof page;
                            bytes = (yield* attachments.blob(image)).size;
                            readError = yield* tx
                                .get("Visit", "a")
                                .pipe(
                                    Effect.match({ onFailure: (error) => error, onSuccess: () => undefined })
                                );
                            return '```json\n{"patient":"Ada","date":"2026-03-04","pain":"severe"}\n```';
                        }),
                });
                return yield* backend.executeFunction("reader", read(visit), uploads);
            })
        )
    );
    expect(bytes).toBe(3);
    expect(readError).toMatchObject({ kind: "NotImplemented" });
    expect(result).toEqual({
        value: { patient: "Ada", date: Temporal.PlainDate.from("2026-03-04") },
        issues: [{ message: "Expected a whole number.", path: ["pain"], code: "invalid" }],
    });
});

test("without a type argument a model function returns its text", async () => {
    const result = await run(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* owned({ writer: () => Effect.succeed("Hello.") });
                return yield* backend.executeFunction("writer", {
                    messages: [{ role: "user", content: [{ kind: "text", value: "Hi" }] }],
                });
            })
        )
    );
    expect(result).toEqual({ value: "Hello.", issues: [] });
});

test("a function that isn't a model can take its return type from a parameter too", async () => {
    const result = await run(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* owned({
                    lookup: (tx) => Effect.as(tx.get("Visit", "missing"), { pain: 2, other: true }),
                });
                return yield* backend.executeFunction("lookup", { shape: visit });
            })
        )
    );
    expect(result).toEqual({
        value: { pain: 2 },
        issues: [{ message: "Not a declared field.", path: ["other"], code: "undeclared" }],
    });
});

test("calls are checked before a handler runs, and results that don't fit fail without their content", async () => {
    let calls = 0;
    const call = (name: string, parameters: Record<string, unknown>, output: unknown = '{"patient":"Ada"}') =>
        run(
            Effect.flip(
                Effect.scoped(
                    Effect.gen(function* () {
                        const backend = yield* owned({
                            reader: () =>
                                Effect.sync(() => {
                                    calls++;
                                    return output;
                                }),
                        });
                        return yield* backend.executeFunction(name, parameters, uploads);
                    })
                )
            )
        );
    expect(await call("reader", read({ kind: "nope" }))).toMatchObject({
        kind: "InvalidRequest",
        issues: [{ message: "Not a type.", path: ["output"] }],
    });
    expect(await call("reader", read(o.attachment({})))).toMatchObject({ kind: "InvalidRequest" });
    expect(await call("reader", { messages: [] })).toMatchObject({ kind: "InvalidRequest" });
    expect(calls).toBe(0);
    expect(await call("reader", read(visit), "Sorry, I can't read this.")).toMatchObject({
        kind: "InvalidResponse",
    });
    const mismatch = await call("reader", read(visit), '["not a visit"]');
    expect(mismatch).toMatchObject({ kind: "ValidationFailed" });
    expect(JSON.stringify(mismatch)).not.toContain("not a visit");
});

test("a provider's results are decoded the same way, and other functions pass through", async () => {
    const backend = makeOntologyBackend({
        ir,
        name: "provider",
        sourceId: "provider",
        supportsIdempotency: false,
        loadSubset: () => Effect.succeed({ rows: [], complete: true }),
        applyAction: () => Effect.die("unused"),
        executeFunction: (name, _parameters, attachmentUploads) =>
            Effect.succeed(name === "reader" ? { pain: attachmentUploads?.length ?? 0 } : "raw"),
    });
    expect(await run(backend.executeFunction("reader", read(visit), uploads))).toEqual({
        value: { pain: 1 },
        issues: [],
    });
    const plain = makeOntologyBackend({
        ir: {
            ...ir,
            functions: [{ name: "echo", displayName: "Echo", parameters: [], returnType: o.string({}) }],
        },
        name: "provider",
        sourceId: "provider",
        supportsIdempotency: false,
        loadSubset: () => Effect.succeed({ rows: [], complete: true }),
        applyAction: () => Effect.die("unused"),
        executeFunction: () => Effect.succeed("raw"),
    });
    expect(await run(plain.executeFunction("echo", {}))).toBe("raw");
});

test("model functions are pulled by name only, and a missing name is left out", async () => {
    const metadata = makeMetadataBackend(ir);
    const names = (definition: OntologyIR) => definition.functions.map((fn) => fn.name);
    expect(names(await run(pull(metadata, { functionNames: [] })))).toEqual([]);
    expect(
        names(await run(pull(metadata, { functionNames: [], modelNames: ["reader", "absent", "lookup"] })))
    ).toEqual(["reader"]);
    expect(names(await run(pull(metadata, { functionNames: ["lookup"], modelNames: ["writer"] })))).toEqual([
        "lookup",
        "writer",
    ]);
});
