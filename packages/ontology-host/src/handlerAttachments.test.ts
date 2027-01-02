import { it } from "@effect/vitest";
import {
    implementOntology,
    schema as s,
    slice,
    type AttachmentReader,
    type ByteSource,
} from "@party-stack/ontology-spec";
import { lte, metadata } from "@party-stack/ontology-spec/expression";
import * as q from "@party-stack/ontology-spec/query/ir";
import { build, guestAction } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { expect } from "vite-plus/test";
import { authenticatedHost, session } from "./installation.fixture.js";
import type { attachment } from "@party-stack/ontology-spec/values";

const platform = Platform.layer(MemoryRuntime.layer);
const string = s.string();
const write = s.actionType({ parameters: { op: string }, returnType: string });
const file = s.attachment({ checks: [{ test: (v) => lte(metadata(v).size, 10) }] });
const signature = s.functionSignature({ parameters: {}, returnType: string });
const ir = s.ontology({
    id: "records",
    user: string,
    objectTypes: {
        Note: s.objectType({ primaryKey: "id", properties: { id: string, files: s.list(file) } }),
    },
    functions: { preview: signature, metadata: signature },
    actionTypes: { write, impostor: write },
    policy: {
        objects: {
            select: [
                q.sub("mine", {
                    from: { source: { objectType: "Note" }, binding: "n" },
                    where: q.eq(q.field("n", "id"), q.user()),
                    select: ["id", "files"].map((key) => q.selectField(key, q.field("n", key))),
                }),
            ],
        },
        actions: ["write", "impostor"].map((actionType) => ({ actionType, check: q.literal(true) })),
        functions: ["preview", "metadata"].map((name) => ({
            function: name,
            check: q.literal(true),
            // Extra rows for computation do not grant access to the underlying files.
            additionalObjects:
                name === "preview"
                    ? {
                          select: [
                              q.sub("calculation", {
                                  from: { source: { objectType: "Note" }, binding: "n" },
                                  select: ["id", "files"].map((key) => q.selectField(key, q.field("n", key))),
                              }),
                          ],
                      }
                    : undefined,
        })),
    },
});

it("limits reads to functions and effect actions, and uploads to effect actions", () => {
    implementOntology(ir, {
        functions: {
            preview: async (_, ctx) => {
                if (false) {
                    // @ts-expect-error Only an effect action can create an attachment.
                    await ctx.attachments.create(new Blob());
                }
                return (await ctx.attachments.metadata({ id: "test" })).name ?? "";
            },
            metadata: (_, ctx) =>
                ctx.effect.attachments.metadata({ id: "test" }).pipe(Effect.map((m) => m.type ?? "")),
        },
        actionTypes: {
            write: {
                mode: "effect",
                run: async (_, ctx) => {
                    const handle = await ctx.attachments.create(new Blob(["abc"]));
                    await ctx.transaction((tx) => tx.put("Note", { id: "alice", files: [handle] }));
                    return handle.id;
                },
            },
            impostor: {
                mode: "atomic",
                run: (_, ctx) => {
                    // @ts-expect-error Blob storage is outside the atomic transaction.
                    return ctx.attachments.metadata({ id: "x" });
                },
            },
        },
    });
});

type View = { attachments: AttachmentReader };
const setup = Effect.fnUntraced(function* () {
    let saved!: attachment;
    let captured!: ByteSource;
    let savedReader!: AttachmentReader;
    let subject: attachment = { id: "empty" };
    const site = yield* authenticatedHost({
        loadJavaScript: () =>
            Effect.succeed({
                preview: async (_: {}, ctx: View) => {
                    savedReader = ctx.attachments;
                    captured = await ctx.attachments.open(subject);
                    return (await ctx.attachments.blob(slice(subject, { offset: 1, length: 3 }))).text();
                },
                metadata: async (_: {}, ctx: View) => JSON.stringify(await ctx.attachments.metadata(subject)),
                impostor: guestAction(async (_, ctx) => String(!!ctx.attachments)),
                write: guestAction(async ({ op }, ctx) => {
                    const files = ctx.attachments!;
                    const id = ctx.user as string;
                    if (op === "clear") {
                        await ctx.transaction((tx) => tx.put("Note", { id, files: [] }));
                        return "cleared";
                    }
                    if (op === "steal" || op === "copy") {
                        if (op === "steal") return (await files.blob(subject)).text();
                        await ctx.transaction((tx) => tx.put("Note", { id, files: [subject] }));
                        return "forbidden";
                    }
                    const previous = await ctx.transaction((tx) => tx.get("Note", id));
                    const list = (previous?.files ?? []) as attachment[];
                    if (op === "show") {
                        subject = list[0]!;
                        return (await files.blob(slice(subject, { offset: 2, length: 2 }))).text();
                    }
                    const body = op === "long" ? "way too long" : "hello";
                    const upload = await files.create({
                        stream: new Blob([body]).stream(),
                        name: "résumé.txt",
                        type: "text/plain",
                        size: op === "lie" ? 2 : body.length,
                    });
                    if (op === "fail") throw new Error("Aborted before commit");
                    if (op === "new") saved = upload;
                    if (op === "copyPrevious") return (await files.blob(saved)).text();
                    const check = await (await files.blob(upload)).text();
                    await ctx.transaction((tx) =>
                        tx.put("Note", {
                            id,
                            files: [...list, op === "fake" ? { ...upload, type: "bad" } : upload],
                        })
                    );
                    return check;
                }),
            }),
    });
    const target = implementOntology(ir, {
        functions: { preview: { javascript: "app" }, metadata: { javascript: "app" } },
        actionTypes: {
            write: { mode: "effect", javascript: "app" },
            impostor: { mode: "atomic", javascript: "app" },
        },
    });
    yield* site.deploy("attachments", build(target), session("alice"));
    const binding = yield* site.bind("attachments", ir);
    const alice = (yield* binding.get({ user: "alice" })).backend;
    const bob = (yield* binding.get({ user: "bob" })).backend;
    const invoke = (op: string, as = alice, id = op) =>
        Effect.map(as.applyAction({ name: "write", id, parameters: { op } }), (r) => r.result);
    return {
        alice,
        bob,
        invoke,
        stale: () => ({ savedReader, captured, subject }),
        forge: (file: attachment) => {
            subject = file;
        },
    };
});
it.live(
    "commits and reopens uploaded files under current policy, including byte slices, with no ambient access by id",
    () =>
        Effect.gen(function* () {
            const { alice, bob, invoke, stale, forge } = yield* setup();
            expect(yield* invoke("new")).toBe("hello");
            expect(yield* invoke("show")).toBe("ll");
            expect(yield* alice.executeFunction("preview", {})).toBe("ell");
            const { captured, savedReader, subject } = stale();
            expect(subject.source).toEqual({ objectType: "Note", property: "files", primaryKey: "alice" });
            expect(yield* Effect.isFailure(Effect.tryPromise(() => savedReader.blob(subject)))).toBe(true);
            expect(yield* Effect.exit(Stream.runCollect(captured.stream))).toMatchObject({ _tag: "Failure" });
            expect(JSON.parse((yield* alice.executeFunction("metadata", {})) as string)).toMatchObject({
                name: "résumé.txt",
                size: 5,
                type: "text/plain",
            });
            expect(yield* Effect.isFailure(bob.executeFunction("metadata", {}))).toBe(true);
            expect(yield* Effect.isFailure(bob.executeFunction("preview", {}))).toBe(true);
            expect(yield* Effect.isFailure(invoke("steal", bob))).toBe(true);
            expect(yield* Effect.isFailure(invoke("copy", bob))).toBe(true);
            expect(yield* Effect.isFailure(invoke("copyPrevious"))).toBe(true);
            forge({ id: subject.id });
            expect(yield* Effect.isFailure(alice.executeFunction("metadata", {}))).toBe(true);
            forge(subject);
            expect(yield* invoke("append")).toBe("hello");
            expect(yield* alice.executeFunction("preview", {})).toBe("ell");
            expect(yield* invoke("clear")).toBe("cleared");
            expect(yield* Effect.isFailure(alice.executeFunction("metadata", {}))).toBe(true);
        }).pipe(Effect.provide(platform))
);
it.live(
    "rejects misleading sizes, failed uploads, mismatched handle types and out of range bytes before changing an object",
    () =>
        Effect.gen(function* () {
            const { alice, invoke } = yield* setup();
            expect(
                (yield* alice.applyAction({ id: "a", name: "impostor", parameters: { op: "x" } })).result
            ).toBe("false");
            for (const op of ["lie", "fail", "long", "fake"])
                expect(yield* Effect.isFailure(invoke(op)), op).toBe(true);
            expect(yield* invoke("new")).toBe("hello");
            expect(yield* invoke("show")).toBe("ll");
        }).pipe(Effect.provide(platform))
);
