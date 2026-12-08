import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vite-plus/test";
import { createOntologyClient } from "./client.js";
import { createLiveOntology } from "./live/LiveOntology.js";
import { localClient } from "./local.js";
import type { GenerateHandler } from "@party-stack/ontology-backend";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Visit",
            displayName: "Visit",
            pluralDisplayName: "Visits",
            primaryKey: "id",
            properties: [{ name: "id", displayName: "ID", type: o.string({}) }],
        },
    ],
    models: [{ name: "reader", displayName: "Reader", inputMediaTypes: ["image/png"] }],
};
const visit = o.struct({
    fields: [
        { name: "patient", displayName: "Patient", type: o.optional({ type: o.string({}) }) },
        { name: "date", displayName: "Date", type: o.optional({ type: o.date({}) }) },
        { name: "pain", displayName: "Pain", type: o.optional({ type: o.integer({}) }) },
    ],
});
const scan = () => new Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], { type: "image/png" });

/** A model that reports what it was given: the page's byte count as the pain score. */
const reader: GenerateHandler = (request, inputs) =>
    Effect.succeed({
        output: JSON.stringify({
            patient: request.instructions === "Read the visit." ? "Ada" : "?",
            date: "2026-03-04",
            pain: inputs[0]?.blob.size ?? -1,
            extra: "dropped",
        }),
    });

const owned = (models: Record<string, GenerateHandler>) =>
    Effect.gen(function* () {
        return yield* makeOwnedBackend({
            namespace: "generate",
            ir,
            tables: yield* Memory.make(),
            mutators: {},
            models,
        });
    });

const serve = (models: Record<string, GenerateHandler>) =>
    Effect.gen(function* () {
        const platform = yield* Layer.build(Runtimes.layer(MemoryRuntime.layer));
        return yield* makeOntologyServer({
            enableRealtime: true,
            replicas: {},
            routes: {
                visits: {
                    kind: "replica",
                    definition: { kind: "static", ir },
                    backend: yield* owned(models),
                    dangerouslyAllowInternalAccess: true,
                },
            },
        }).pipe(Effect.provideContext(platform));
    });

const fill = async (live: Awaited<ReturnType<typeof createLiveOntology>>) => {
    const { attachment } = await live.attachments.create(scan(), {
        target: { kind: "generateInput", model: "reader" },
    });
    return live.generate({
        model: "reader",
        instructions: "Read the visit.",
        messages: [
            {
                role: "user",
                content: [
                    { kind: "attachment", attachment },
                    { kind: "text", text: "Fill it." },
                ],
            },
        ],
        output: visit,
    });
};

test("an in-process view generates typed output from an image", async () => {
    const live = await createLiveOntology({ ir, backend: owned({ reader }) });
    try {
        const result = await fill(live);
        expect(result.value).toEqual({
            patient: "Ada",
            date: Temporal.PlainDate.from("2026-03-04"),
            pain: 7,
        });
        expect(result.issues).toEqual([
            { message: "Not a declared field.", path: ["extra"], code: "undeclared" },
        ]);
        // The value is typed from the output type written inline, not `unknown` or `any`.
        const typed: { patient?: string; date?: Temporal.PlainDate; pain?: number } = result.value;
        // @ts-expect-error A visit isn't a number.
        const notAny: number = result.value;
        expect([typed, notAny]).toHaveLength(2);
        const text = await live.generate({
            model: "reader",
            messages: [{ role: "user", content: [{ kind: "text", text: "Hi" }] }],
        });
        // Without an output type the value is text.
        const words: string = text.value;
        expect(typeof words).toBe("string");
    } finally {
        await live.cleanup();
    }
});

test("a view over a server stages its images there and gets the decoded result back", async () => {
    const client = await createOntologyClient(localClient(serve({ reader })));
    try {
        const live = await createLiveOntology({ client, ontology: "visits" });
        try {
            const result = await fill(live);
            expect(result.value).toEqual({
                patient: "Ada",
                date: Temporal.PlainDate.from("2026-03-04"),
                pain: 7,
            });
            await expect(
                live.generate({
                    model: "missing",
                    messages: [{ role: "user", content: [{ kind: "text", text: "Hi" }] }],
                })
            ).rejects.toMatchObject({ kind: "InvalidRequest" });
        } finally {
            await live.cleanup();
        }
    } finally {
        await client.cleanup();
    }
});

test("aborting a call interrupts the model at the server", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    let interrupted = false;
    const slow: GenerateHandler = () =>
        Effect.sync(() => started()).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))
        );
    const client = await createOntologyClient(localClient(serve({ reader: slow })));
    try {
        const live = await createLiveOntology({ client, ontology: "visits" });
        try {
            const controller = new AbortController();
            const call = live.generate(
                { model: "reader", messages: [{ role: "user", content: [{ kind: "text", text: "Hi" }] }] },
                { signal: controller.signal }
            );
            await running;
            controller.abort();
            await expect(call).rejects.toBeDefined();
            await expect.poll(() => interrupted).toBe(true);
        } finally {
            await live.cleanup();
        }
    } finally {
        await client.cleanup();
    }
});
