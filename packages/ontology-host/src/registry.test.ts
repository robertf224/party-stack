import { it } from "@effect/vitest";
import { supportsActionRetry } from "@party-stack/ontology-backend";
import { implementOntology, schema as s } from "@party-stack/ontology-spec";
import { defaultBlobBufferLimit } from "@party-stack/ontology-storage/blobs";
import { build, encodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { makeHost, openHosting, openRegistry, registryOntology, type BoundOntology } from "./index.js";

const graph = build(
    implementOntology(
        s.ontology({
            id: "notes",
            functions: { count: s.functionSignature({ parameters: {}, returnType: s.integer() }) },
        }),
        { functions: { count: { javascript: "export const count = () => 123" } } }
    )
);
const text = encodeGraph(graph);
const attachment = { id: "file" };
const upload = { attachment, blob: new Blob([text]) };
const request = {
    name: "publish",
    id: "submit",
    parameters: { graph: attachment, release: graph.id },
    attachmentUploads: [upload],
};
const installation = {
    authenticate: (credential: string) => Effect.succeed(credential === "ticket" ? "installer" : undefined),
    authorize: () => Effect.succeed(true),
};
const memory = Platform.layer(MemoryRuntime.layer);

it.effect("an installer cannot publish without a live, independent grant for the digest", ({ expect }) =>
    Effect.gen(function* () {
        let reads = 0;
        let account: string | undefined;
        let granted = false;
        const publish = (registry: BoundOntology, duringUpload?: () => void) =>
            registry.backend.applyAction({
                ...request,
                attachmentUploads: [
                    {
                        attachment,
                        blob: {
                            type: "application/json",
                            stream: Stream.sync(() => {
                                reads++;
                                duringUpload?.();
                                return new TextEncoder().encode(text);
                            }),
                        },
                    },
                ],
            });
        const disabled = yield* makeHost({ installation });
        expect((yield* Effect.flip(publish(yield* openRegistry(disabled, "ticket")))).kind).toBe("Forbidden");
        const host = yield* makeHost({
            installation,
            publication: {
                authenticate: (credential: string) =>
                    Effect.succeed(credential === "ticket" ? account : undefined),
                authorize: (_, release) => Effect.succeed(granted && release === graph.id),
            },
        });
        const registry = yield* openRegistry(host, "ticket");
        expect((yield* Effect.flip(publish(registry))).kind).toBe("Unauthenticated");
        account = "publisher";
        expect((yield* Effect.flip(publish(registry))).kind).toBe("Forbidden");
        expect(reads).toBe(0);
        granted = true;
        const revoked = yield* Effect.flip(
            publish(registry, () => {
                granted = false;
            })
        );
        expect(revoked.kind).toBe("Forbidden");
        granted = true;
        const switched = yield* Effect.flip(
            publish(registry, () => {
                account = "another";
            })
        );
        expect(switched.kind).toBe("Forbidden");
        expect(reads).toBe(2);
        const installer = yield* openHosting(host, "ticket");
        const plan = installer.backend.executeFunction("plan", { name: "notes", release: graph.id });
        expect((yield* Effect.flip(plan)).kind).toBe("NotFound");
        expect((yield* Effect.flip(host.current("notes"))).kind).toBe("NotFound");
    }).pipe(Effect.scoped, Effect.provide(memory))
);

it.effect(
    "the registry verifies one bounded upload and stores only the exact graph without loading code",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* makeHost({
                installation,
                publication: {
                    authenticate: (credential: string) =>
                        Effect.succeed(credential === "key" ? "publisher" : undefined),
                    authorize: (user) => Effect.succeed(user === "publisher"),
                },
                loadJavaScript: () => Effect.die("Publication must not load code."),
            });
            const registry = yield* openRegistry(host, "key");
            expect(registry.ir).toBe(registryOntology);
            expect(registry.context).toEqual({});
            expect(supportsActionRetry(registry.backend, "publish")).toBe(false);
            const publish = registry.backend.applyAction;
            const oversized = { type: "", size: defaultBlobBufferLimit + 1, stream: Stream.die("too large") };
            const tampered = new Blob([text.replace("() => 123", "() => 456")]);
            for (const invalid of [
                { parameters: { ...request.parameters, user: "publisher" } },
                { parameters: { ...request.parameters, credential: "key" } },
                { parameters: { ...request.parameters, release: "0".repeat(64) } },
                { parameters: { ...request.parameters, graph: { id: "other" } } },
                { attachmentUploads: [] },
                { attachmentUploads: [upload, upload] },
                { attachmentUploads: [{ attachment, blob: oversized }] },
                { attachmentUploads: [{ attachment, blob: tampered }] },
            ])
                expect((yield* Effect.flip(publish({ ...request, ...invalid }))).kind).toBe("InvalidRequest");
            const target = { name: "notes", release: graph.id };
            const plan = (credential: string) => host.plan(target.name, target.release, { credential });
            expect((yield* Effect.flip(plan("ticket"))).kind).toBe("NotFound");
            const receipt = yield* publish(request);
            expect(receipt).toEqual({ operationId: "submit", outcome: "committed", result: graph.id });
            expect(yield* publish(request)).toEqual(receipt);
            const overwrite = publish({ ...request, attachmentUploads: [{ attachment, blob: tampered }] });
            expect((yield* Effect.flip(overwrite)).kind).toBe("InvalidRequest");
            expect((yield* Effect.flip(plan("key"))).kind).toBe("Unauthenticated");
            expect(yield* plan("ticket")).toMatchObject({ ...target, expected: null });
            expect((yield* Effect.flip(host.current("notes"))).kind).toBe("NotFound");
        }).pipe(Effect.scoped, Effect.provide(memory))
);
