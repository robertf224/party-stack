import { it } from "@effect/vitest";
import { compose, fromProperty, egressAuthority } from "@party-stack/ontology-spec";
import {
    implementation,
    provide,
    egress,
    schema as s,
    type EgressClient,
    type EgressReference,
} from "@party-stack/ontology-spec";
import { deriveEgress, deleteObject } from "@party-stack/ontology-spec/program";
import * as q from "@party-stack/ontology-spec/query/ir";
import { guestAction, build, encodeGraph, decodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { authenticatedHost, session } from "./installation.fixture.js";
import { makeHost } from "./index.js";

const id = s.string();
const grant = egress("https://remote.example/api", { methods: ["POST"], webSocket: true });
const app = s.ontology({
    id: "bridge",
    user: id,
    objectTypes: {
        Account: s.objectType({ primaryKey: "id", properties: { id, access: s.egressReference("account") } }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        add: s.actionType({
            parameters: { id },
            program: ({ id }) => [createObject("Account", { id, access: deriveEgress("account") })],
        }),
        revoke: s.actionType({
            parameters: { id: objectReference("Account") },
            program: ({ id }) => [deleteObject(id)],
        }),
        send: s.actionType({ parameters: { id }, returnType: s.string() }),
    }),
    policy: {
        objects: {
            select: [
                q.sub("visible", {
                    from: { source: { objectType: "Account" }, binding: "a" },
                    where: q.eq(q.field("a", "id"), q.user()),
                    select: ["id", "access"].map((name) => q.selectField(name, q.field("a", name))),
                }),
            ],
        },
        actions: ["add", "revoke", "send"].map((actionType) => ({ actionType, check: q.literal(true) })),
    },
});
const graph = decodeGraph(
    encodeGraph(
        build(
            provide(
                implementation(app, {
                    actionTypes: {
                        send: {
                            javascript: "worker",
                            mode: "effect",
                            imports: { fixed: s.egressReference() },
                        },
                    },
                }),
                { account: egressAuthority(grant.origin, grant), fixed: grant }
            )
        )
    )
);

it.live("an effect opens the same scoped transport from an import or a readable object", ({ expect }) =>
    Effect.gen(function* () {
        const calls: string[] = [];
        let last: EgressReference | undefined;
        let stale: EgressClient | undefined;
        let closed = 0;
        const peer = new (class extends EventTarget {
            readyState = 1;
            bufferedAmount = 0;
            send(data: string) {
                this.dispatchEvent(new MessageEvent("message", { data }));
            }
            close() {
                if (this.readyState !== 3) closed++;
                this.readyState = 3;
            }
        })();
        const host = yield* makeHost({
            loadJavaScript: () =>
                Effect.succeed({
                    send: guestAction(async ({ id }, ctx) => {
                        const select = async () => ctx.transaction((tx) => tx.get("Account", String(id)));
                        const ref =
                            id === "fixed"
                                ? ctx.env.fixed!
                                : id === "replay"
                                  ? last!
                                  : id === "copy"
                                    ? { ...ctx.env.fixed! }
                                    : ((await select())?.access as EgressReference);
                        const api = await ctx.egress.open(ref);
                        if (id === "alice") last = ref;
                        stale = api;
                        const reply = await api.fetch("/api/items", {
                            method: "POST",
                            body: new Uint8Array([0, 255]),
                        });
                        if (id !== "alice") return reply.text();
                        const socket = await api.webSocket("/api/watch");
                        const read = socket.receive();
                        await socket.send("echo");
                        return (await reply.text()) + " " + (await read);
                    }),
                }),
        }).pipe(
            Effect.updateService(Platform, (p) => ({
                ...p,
                egress: {
                    version: "network/1",
                    allow: [egressAuthority(grant.origin, grant)],
                    fetch: (request) =>
                        Effect.promise(async () => {
                            calls.push(request.url);
                            return new Response([...new Uint8Array(await request.arrayBuffer())].join(","));
                        }),
                    createWebSocket: (url) =>
                        Effect.sync(() => {
                            calls.push(url);
                            return peer as unknown as WebSocket;
                        }),
                },
            }))
        );
        yield* host.deploy("bridge", graph);
        const binding = yield* host.bind("bridge", app);
        const alice = (yield* binding.get({ user: "alice" })).backend;
        const bob = (yield* binding.get({ user: "bob" })).backend;
        const send = (id: string, call = id) => ({ id: call, name: "send", parameters: { id } });
        yield* alice.applyAction({ name: "add", id: "add", parameters: { id: "alice" } });
        expect((yield* alice.applyAction(send("fixed"))).result).toBe("0,255");
        expect(yield* Effect.isFailure(alice.applyAction(send("copy")))).toBe(true);
        expect((yield* alice.applyAction(send("alice"))).result).toBe("0,255 echo");
        expect(closed).toBe(1);
        yield* Effect.promise(() =>
            expect(stale!.fetch("/api/items", { method: "POST" })).rejects.toBeDefined()
        );
        expect(yield* Effect.isFailure(bob.applyAction(send("replay", "asBob")))).toBe(true);
        yield* alice.applyAction({ name: "revoke", id: "drop", parameters: { id: "alice" } });
        expect(yield* Effect.isFailure(alice.applyAction(send("replay", "afterRevoke")))).toBe(true);
        expect(calls).toEqual([
            "https://remote.example/api/items",
            "https://remote.example/api/items",
            "wss://remote.example/api/watch",
        ]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.live(
    "service actions resolve selected accounts as the service and never borrow a caller's grant",
    ({ expect }) =>
        Effect.gen(function* () {
            const directory = provide(implementation(app), {
                account: egressAuthority(grant.origin + "/api", { methods: ["POST"] }),
            });
            const names = ["personal", "shared", "asCaller"];
            const signature = s.actionType({ parameters: {}, returnType: s.string() });
            const actions = s.ontology({
                id: "mailbox",
                user: id,
                actionTypes: { personal: signature, shared: signature, asCaller: signature },
                policy: {
                    objects: { select: [] },
                    actions: names.map((actionType) => ({ actionType, check: q.literal(true) })),
                },
            });
            const current = {
                mode: "effect",
                javascript: "mail",
                imports: { my: s.egressReference() },
            } as const;
            const sender = implementation(actions, {
                actionTypes: {
                    personal: { ...current, runAs: "mail" },
                    shared: { ...current, runAs: "mail", imports: { team: s.egressReference() } },
                    asCaller: current,
                },
            });
            const selected = (primaryKey: string) =>
                fromProperty(directory, { objectType: "Account", primaryKey, path: ["access"] });
            const assembly = compose({
                id: "accounts",
                imports: {
                    directory,
                    sender: provide(sender, { my: selected("alice"), team: selected("mail") }),
                },
            });
            const requests: string[] = [];
            const use = (slot: string) =>
                guestAction(async (_, ctx) => {
                    const api = await ctx.egress.open(ctx.env[slot]!);
                    await api.fetch("/api/" + slot, { method: "POST" });
                    return ctx.invokedBy + "/" + ctx.user;
                });
            const host = yield* authenticatedHost({
                loadJavaScript: () =>
                    Effect.succeed({ personal: use("my"), asCaller: use("my"), shared: use("team") }),
            }).pipe(
                Effect.updateService(Platform, (p) => ({
                    ...p,
                    egress: {
                        version: "v1",
                        allow: [egressAuthority(grant.origin + "/api", { methods: ["POST"] })],
                        fetch: (req) =>
                            Effect.sync(() => {
                                requests.push(new URL(req.url).pathname);
                                return new Response(null);
                            }),
                    },
                }))
            );
            yield* host.deploy("accounts", build(assembly), session("mail"));
            const client = yield* host.bind("accounts", assembly.ontology);
            const alice = (yield* client.get({ user: "alice" })).backend;
            const mail = (yield* client.get({ user: "mail" })).backend;
            for (const [who, backend] of [
                ["alice", alice],
                ["mail", mail],
            ] as const)
                yield* backend.applyAction({ name: "add", id: "open-" + who, parameters: { id: who } });
            const send = (name: string, id = name) => alice.applyAction({ name, id, parameters: {} });
            expect((yield* send("asCaller")).result).toBe("alice/alice");
            expect(yield* Effect.isFailure(send("personal"))).toBe(true);
            expect((yield* send("shared")).result).toBe("alice/mail");
            yield* mail.applyAction({ name: "revoke", id: "drop", parameters: { id: "mail" } });
            expect(yield* Effect.isFailure(send("shared", "again"))).toBe(true);
            expect(requests).toEqual(["/api/my", "/api/team"]);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
