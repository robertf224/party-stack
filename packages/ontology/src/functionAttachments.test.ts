import { makeOwnedBackend, type OwnedBackendOptions } from "@party-stack/ontology-backend/owned";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { expect, test } from "vite-plus/test";
import { createOntologyClient } from "./client.js";
import { createLiveOntology } from "./live/LiveOntology.js";
import { localClient } from "./local.js";
import type { attachment } from "@party-stack/ontology-spec/values";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    objectTypes: [
        {
            name: "Visit",
            displayName: "Visit",
            pluralDisplayName: "Visits",
            primaryKey: "id",
            properties: [{ name: "id", displayName: "ID", type: o.string({}) }],
        },
    ],
    functions: [
        {
            name: "readPages",
            displayName: "Read pages",
            parameters: [
                {
                    name: "pages",
                    displayName: "Pages",
                    type: o.list({
                        elementType: o.attachment({
                            constraint: {
                                content: o.AttachmentContentConstraint.image({ mediaTypes: ["image/png"] }),
                            },
                        }),
                    }),
                },
                { name: "prompt", displayName: "Prompt", type: o.string({}) },
            ],
            returnType: o.string({}),
        },
    ],
};
const target = { kind: "functionParameter", function: "readPages", parameter: "pages" } as const;
const page = (...bytes: number[]) =>
    new Blob([new Uint8Array([137, 80, 78, 71, ...bytes])], { type: "image/png" });

type Handler = NonNullable<OwnedBackendOptions["functions"]>[string];
/** Reports the pages it was given: their byte counts, so a test can tell the bytes arrived. */
const readPages: Handler = (_tx, parameters, attachments) =>
    Effect.gen(function* () {
        const sizes = yield* Effect.forEach(parameters.pages as attachment[], (value) =>
            Effect.map(attachments.blob(value), (blob) => blob.size)
        );
        return JSON.stringify({ prompt: parameters.prompt, sizes });
    });

const owned = (functions: OwnedBackendOptions["functions"]) =>
    Effect.gen(function* () {
        return yield* makeOwnedBackend({
            namespace: "function-attachments",
            ir,
            tables: yield* Memory.make(),
            mutators: {},
            functions,
        });
    });

const serve = (functions: OwnedBackendOptions["functions"]) =>
    Effect.gen(function* () {
        const platform = yield* Layer.build(Runtimes.layer(MemoryRuntime.layer));
        return yield* makeOntologyServer({
            enableRealtime: true,
            replicas: {},
            routes: {
                visits: {
                    kind: "replica",
                    definition: { kind: "static", ir },
                    backend: yield* owned(functions),
                    dangerouslyAllowInternalAccess: true,
                },
            },
        }).pipe(Effect.provideContext(platform));
    });

const read = async (live: Awaited<ReturnType<typeof createLiveOntology>>) => {
    const first = await live.attachments.create(page(1, 2, 3), { target });
    const second = await live.attachments.create(page(1), { target });
    return live.functions.readPages!({ pages: [first.attachment, second.attachment], prompt: "Fill it." });
};

test("a function receives attachments the caller just created, in process", async () => {
    const live = await createLiveOntology({ ir, backend: owned({ readPages }) });
    try {
        expect(JSON.parse((await read(live)) as string)).toEqual({ prompt: "Fill it.", sizes: [7, 5] });
    } finally {
        await live.cleanup();
    }
});

test("a view over a server stages the attachments there before the call", async () => {
    const client = await createOntologyClient(localClient(serve({ readPages })));
    try {
        const live = await createLiveOntology({ client, ontology: "visits" });
        try {
            expect(JSON.parse((await read(live)) as string)).toEqual({ prompt: "Fill it.", sizes: [7, 5] });
        } finally {
            await live.cleanup();
        }
    } finally {
        await client.cleanup();
    }
});

test("the attachment target checks a file against the parameter's attachment type", async () => {
    const live = await createLiveOntology({ ir, backend: owned({ readPages }) });
    try {
        await expect(
            live.attachments.create(new Blob([new Uint8Array([1])], { type: "image/jpeg" }), { target })
        ).rejects.toBeDefined();
    } finally {
        await live.cleanup();
    }
});

test("aborting a function call interrupts it at the server", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    let interrupted = false;
    const slow: Handler = () =>
        Effect.sync(() => started()).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))
        );
    const client = await createOntologyClient(localClient(serve({ readPages: slow })));
    try {
        const live = await createLiveOntology({ client, ontology: "visits" });
        try {
            const controller = new AbortController();
            const call = live.functions.readPages!(
                { pages: [], prompt: "Hi" },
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
