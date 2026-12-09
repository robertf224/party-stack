import { makeOwnedBackend, type OwnedBackendOptions } from "@party-stack/ontology-backend/owned";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { o, type OntologyDefinition, type OntologyIR } from "@party-stack/ontology-spec";
import { modelFunction, modelInputTarget } from "@party-stack/ontology-spec/models";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vite-plus/test";
import { createOntologyClient } from "./client.js";
import { createLiveOntology } from "./live/LiveOntology.js";
import { localClient } from "./local.js";
import type { ModelParameters } from "@party-stack/ontology-spec/models";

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
    functions: [modelFunction({ name: "reader", displayName: "Reader", inputMediaTypes: ["image/png"] })],
};
/** The definition `ontology generate` writes for this IR. */
type Visits = OntologyDefinition & {
    functions: {
        reader: {
            parameters: Omit<ModelParameters, "output"> & { output?: unknown };
            returnType: string;
            returnTypeArgument: "output";
        };
    };
};
const visit = o.struct({
    fields: [
        { name: "patient", displayName: "Patient", type: o.optional({ type: o.string({}) }) },
        { name: "date", displayName: "Date", type: o.optional({ type: o.date({}) }) },
        { name: "pain", displayName: "Pain", type: o.optional({ type: o.integer({}) }) },
    ],
});
const scan = () => new Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], { type: "image/png" });

type Handler = NonNullable<OwnedBackendOptions["functions"]>[string];
/** A model that reports what it was given: the image's byte count as the pain score. */
const reader: Handler = (_tx, parameters, attachments) =>
    Effect.gen(function* () {
        const messages = parameters.messages as ModelParameters["messages"];
        const image = messages[0]!.content.find((part) => part.kind === "attachment");
        const size = image?.kind === "attachment" ? (yield* attachments.blob(image.value)).size : -1;
        return JSON.stringify({
            patient: parameters.instructions === "Read the visit." ? "Ada" : "?",
            date: "2026-03-04",
            pain: size,
            extra: "dropped",
        });
    });

const owned = (functions: OwnedBackendOptions["functions"]) =>
    Effect.gen(function* () {
        return yield* makeOwnedBackend({
            namespace: "model-functions",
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

const fill = async (live: Awaited<ReturnType<typeof createLiveOntology<Visits>>>) => {
    const { attachment } = await live.attachments.create(scan(), { target: modelInputTarget("reader") });
    return live.functions.reader({
        instructions: "Read the visit.",
        messages: [
            {
                role: "user",
                content: [
                    { kind: "attachment", value: attachment },
                    { kind: "text", value: "Fill it." },
                ],
            },
        ],
        output: visit,
    });
};

test("an in-process view calls a model function with an image and gets a typed value", async () => {
    const live = await createLiveOntology<Visits>({ ir, backend: owned({ reader }) });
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
    } finally {
        await live.cleanup();
    }
});

test("a view over a server stages the image there and gets the decoded result back", async () => {
    const client = await createOntologyClient(localClient(serve({ reader })));
    try {
        const live = await createLiveOntology<Visits>({ client, ontology: "visits" });
        try {
            const result = await fill(live);
            expect(result.value).toEqual({
                patient: "Ada",
                date: Temporal.PlainDate.from("2026-03-04"),
                pain: 7,
            });
            const text = await live.functions
                .reader({ messages: [{ role: "user", content: [] }] })
                .catch((e) => e);
            expect(text).toMatchObject({ kind: "InvalidRequest" });
        } finally {
            await live.cleanup();
        }
    } finally {
        await client.cleanup();
    }
});

test("aborting a call interrupts the model function at the server", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    let interrupted = false;
    const slow: Handler = () =>
        Effect.sync(() => started()).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))
        );
    const client = await createOntologyClient(localClient(serve({ reader: slow })));
    try {
        const live = await createLiveOntology<Visits>({ client, ontology: "visits" });
        try {
            const controller = new AbortController();
            const call = live.functions.reader(
                { messages: [{ role: "user", content: [{ kind: "text", value: "Hi" }] }] },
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
