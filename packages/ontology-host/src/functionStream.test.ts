import { it } from "@effect/vitest";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { provide } from "@party-stack/ontology-spec";
import { egress, implementation, schema as s } from "@party-stack/ontology-spec";
import { deleteObject } from "@party-stack/ontology-spec/program";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { user, eq, exists, field, literal, sub, selectField } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { expect } from "vite-plus/test";
import { functionProvider } from "./index.js";
import { makeHost } from "./index.js";

const signature = s.functionSignature({ parameters: {}, returnType: s.stream(s.string()) });
const from = { source: { objectType: "Membership" }, binding: "m" };
const where = eq(field("m", "id"), user());
const check = exists({ from, where });
const app = s.ontology({
    id: "assistant",
    user: s.string(),
    objectTypes: { Membership: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
    actionTypes: ({ createObject, objectReference }) => ({
        join: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Membership", { id })],
        }),
        leave: s.actionType({
            parameters: { id: objectReference("Membership") },
            program: ({ id }) => [deleteObject(id)],
        }),
    }),
    functions: { answer: signature, read: signature, local: signature },
    policy: {
        objects: { select: [sub("mine", { from, where, select: [selectField("id", field("m", "id"))] })] },
        actions: ["join", "leave"].map((actionType) => ({ actionType, check: literal(true) })),
        functions: ["answer", "read", "local"].map((name) => ({ function: name, check })),
    },
});
const query = queryBuilder<typeof app.Type>().from({ member: "Membership" });
const imports = { model: egress("https://model.example") };
const graph = build(
    provide(
        implementation(app, {
            functions: {
                answer: { imports: { model: s.egressReference() }, run: { javascript: "answer" } },
                read: { javascript: "read" },
                local: { javascript: "local" },
            },
        }),
        { model: imports.model }
    )
);
it.live(
    "checks admission and every new read or outbound request without re-authorizing already computed output",
    () =>
        Effect.gen(function* () {
            const calls: string[] = [];
            const closed: string[] = [];
            let entered = 0;
            const handlers = provide(
                implementation(app, {
                    functions: {
                        answer: {
                            imports: { model: s.egressReference() },
                            run: async function* (_, { ontology, env }) {
                                entered++;
                                const model = await ontology.egress.open(env.model);
                                try {
                                    yield await (await model.fetch("/first")).text();
                                    yield "already computed";
                                    yield await (await model.fetch("/second")).text();
                                } finally {
                                    closed.push("answer");
                                }
                            },
                        },
                        read: (_, { ontology }) =>
                            Stream.fromIterable([1, 2]).pipe(
                                Stream.mapEffect(() => ontology.effect.query(query)),
                                Stream.map((rows) => rows[0]?.id ?? ""),
                                Stream.ensuring(
                                    Effect.sync(() => {
                                        closed.push("read");
                                    })
                                )
                            ),
                        local: async function* () {
                            try {
                                yield "one";
                                yield "two";
                            } finally {
                                closed.push("local");
                            }
                        },
                    },
                }),
                { model: imports.model }
            );
            const host = yield* makeHost({
                loadJavaScript: () =>
                    Effect.succeed({ ...handlers.functions, answer: handlers.functions.answer.run }),
            }).pipe(
                Effect.updateService(Platform, (p) => ({
                    ...p,
                    egress: {
                        version: "1",
                        allow: [imports.model],
                        fetch: (req: Request) =>
                            Effect.sync(() => {
                                calls.push(new URL(req.url).pathname);
                                return new Response("token");
                            }),
                    },
                }))
            );
            yield* host.deploy("assistant", graph);
            const binding = yield* host.bind("assistant", app);
            const { backend } = yield* binding.get({ user: "sam" });
            const answer = backend.streamFunction!("answer", {});
            expect(entered).toBe(0);
            expect(yield* Effect.isFailure(Stream.runDrain(answer))).toBe(true);
            expect(entered).toBe(0);
            const join = (id: string) => backend.applyAction({ id, name: "join", parameters: { id: "sam" } });
            const leave = (id: string) =>
                backend.applyAction({ id, name: "leave", parameters: { id: "sam" } });
            yield* join("start");
            const items: unknown[] = [];
            const record = (id: string) => (value: unknown) =>
                Effect.gen(function* () {
                    items.push(value);
                    if (items.length === 1) yield* leave(id);
                });
            expect(yield* Effect.isFailure(Stream.runForEach(answer, record("revoke")))).toBe(true);
            expect(entered).toBe(1);
            expect(items).toEqual(["token", "already computed"]);
            expect(calls).toEqual(["/first"]);
            yield* join("restart");
            items.length = 0;
            expect(
                yield* Effect.isFailure(
                    Stream.runForEach(backend.streamFunction!("read", {}), record("remove"))
                )
            ).toBe(true);
            expect(items).toEqual(["sam"]);
            yield* join("again");
            expect(
                yield* backend.streamFunction!("local", {}).pipe(Stream.take(1), Stream.runCollect)
            ).toEqual(["one"]);
            expect(closed).toEqual(["answer", "read", "local"]);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.effect("external streams see the bound account, including when consumed from a different fiber", () =>
    Effect.gen(function* () {
        const service = s.ontology({ id: "identity", user: s.string(), functions: { who: signature } });
        const host = yield* makeHost({
            providers: [
                functionProvider("account", {
                    version: "1",
                    run: () => Stream.fromEffect(Effect.map(CurrentUser, String)),
                }),
            ],
        });
        yield* host.deploy(
            "account",
            build(
                implementation(service, {
                    functions: { who: { external: "account", version: "1" } },
                })
            )
        );
        const bound = yield* host.bind("account", service);
        const viewer = yield* bound.get({ user: "alice" });
        const items = yield* Stream.runCollect(viewer.backend.streamFunction!("who", {})).pipe(
            Effect.provideService(CurrentUser, "bob")
        );
        expect(items).toEqual(["alice"]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
