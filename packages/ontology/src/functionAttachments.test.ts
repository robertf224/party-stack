import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import {
    objectExecutor,
    makeOntologyBackend,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import { makeReplicaHost } from "@party-stack/ontology-host";
import { replicaResolver, makeOntologyServer } from "@party-stack/ontology-server";
import { serveOntologyWorker } from "@party-stack/ontology-server/rpc/worker";
import { Type, AttachmentContentConstraint, type OntologyIR } from "@party-stack/ontology-spec";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { expect, test } from "vite-plus/test";
import { createOntologyServerClient } from "./client.js";
import { createOntologyReplica } from "./live/OntologyReplica.js";
import { localClient } from "./local.js";
import { workerClient } from "./worker.js";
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
            properties: [{ name: "id", displayName: "ID", type: Type.string({}) }],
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
                    type: Type.list({
                        elementType: Type.attachment({
                            constraint: {
                                content: AttachmentContentConstraint.image({ mediaTypes: ["image/png"] }),
                            },
                        }),
                    }),
                },
                { name: "prompt", displayName: "Prompt", type: Type.string({}) },
            ],
            returnType: Type.string({}),
        },
    ],
};
const target = { kind: "functionParameter", function: "readPages", parameter: "pages" } as const;
const page = (...bytes: number[]) =>
    new Blob([new Uint8Array([137, 80, 78, 71, ...bytes])], { type: "image/png" });

type Handler = OntologyBackendService["executeFunction"];

const readPages: Handler = (_name, parameters, uploads) =>
    Effect.gen(function* () {
        const sizes = new Map<string, number>();
        for (const { attachment, blob } of uploads ?? []) {
            const bytes = yield* collectByteBlob(blob).pipe(Effect.orDie);
            sizes.set(attachment.id, bytes.size);
        }
        return JSON.stringify({
            prompt: parameters.prompt,
            sizes: (parameters.pages as attachment[]).map(({ id }) => sizes.get(id)),
        });
    });

const provider = (executeFunction: Handler) =>
    makeOntologyBackend({
        name: "pages",
        sourceId: "pages",
        supportsIdempotency: false,
        ir,
        execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
        applyAction: () => Effect.die("Unexpected action"),
        executeFunction,
    });

const serve = (executeFunction: Handler) =>
    Effect.gen(function* () {
        const platform = yield* Layer.build(Platform.layer(MemoryRuntime.layer));
        const localReplicas = yield* makeReplicaHost({
            resolve: {
                visits: {
                    definition: { kind: "static", ir },
                    backend: provider(executeFunction),
                },
            },
        }).pipe(Effect.provideContext(platform));
        return yield* makeOntologyServer({
            enableRealtime: true,
            resolve: replicaResolver(localReplicas, { dangerouslyAllowInternalAccess: true }),
        });
    });

const worker = Effect.gen(function* () {
    const { port1, port2 } = new MessageChannel();
    yield* Effect.addFinalizer(() => Effect.sync(() => port1.close()));
    yield* serveOntologyWorker(serve(readPages)).pipe(
        Effect.provide(BrowserWorkerRunner.layerMessagePort(port1))
    );
    return yield* workerClient(() => port2);
});

for (const transport of ["local", "worker"] as const) {
    test(`a ${transport} replica forwards inline files and reusable handles without reordering`, async () => {
        const client = await createOntologyServerClient(
            transport === "local" ? localClient(serve(readPages)) : worker
        );
        try {
            const live = await createOntologyReplica({ client, ontology: "visits" });
            try {
                const { attachment } = await live.attachments.create(page(1, 2, 3), { target });
                const file = new File([new Uint8Array(135000)], "page.png", { type: "image/png" });
                const raw = await live.functions.readPages!({
                    pages: [attachment, file, page(1), attachment],
                    prompt: "Fill it.",
                });
                expect(JSON.parse(raw as string)).toEqual({ prompt: "Fill it.", sizes: [7, 135000, 5, 7] });
            } finally {
                await live.cleanup();
            }
        } finally {
            await client.cleanup();
        }
    });
}

test("the attachment target checks a file against the parameter's attachment type", async () => {
    const live = await createOntologyReplica({ ir, backend: Effect.succeed(provider(readPages)) });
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
    const slow: Handler = (...call) =>
        readPages(...call).pipe(
            Effect.andThen(Effect.sync(() => started())),
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))
        );
    const client = await createOntologyServerClient(localClient(serve(slow)));
    try {
        const live = await createOntologyReplica({ client, ontology: "visits" });
        try {
            const controller = new AbortController();
            const call = live.functions.readPages!(
                { pages: [page(1)], prompt: "Hi" },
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
