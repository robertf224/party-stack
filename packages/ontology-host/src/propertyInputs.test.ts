import { it } from "@effect/vitest";
import {
    compose,
    getObject,
    implementation,
    provide,
    schema as s,
    adapter,
} from "@party-stack/ontology-spec";
import { deleteObject, updateObject } from "@party-stack/ontology-spec/program";
import * as q from "@party-stack/ontology-spec/query/ir";
import { build, guestAction, module, encodeGraph, decodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect, expectTypeOf } from "vite-plus/test";
import { authenticatedHost, session } from "./installation.fixture.js";

const platform = Platform.layer(MemoryRuntime.layer);
const options = s.struct({ zone: s.string(), languages: s.list(s.string()) });
const preferences = s.ontology({
    id: "settings",
    user: s.string(),
    objectTypes: {
        Preference: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), settings: options },
            lifecycle: { create: "add", update: "change", delete: "remove" },
        }),
    },
    actionTypes: ({ objectReference, createObject }) => ({
        add: s.actionType({
            parameters: { id: s.string(), settings: options },
            program: (row) => [createObject("Preference", row)],
        }),
        change: s.actionType({
            parameters: { target: objectReference("Preference"), settings: options },
            program: ({ target, settings }) => [updateObject(target, { settings })],
        }),
        remove: s.actionType({
            parameters: { target: objectReference("Preference") },
            program: ({ target }) => [deleteObject(target)],
        }),
    }),
    policy: {
        objects: {
            select: [
                q.sub("mine", {
                    from: { source: { objectType: "Preference" }, binding: "p" },
                    where: q.eq(q.field("p", "id"), q.user()),
                    select: ["id", "settings"].map((n) => q.selectField(n, q.field("p", n))),
                }),
            ],
        },
        actions: ["add", "change", "remove"].map((actionType) => ({ actionType, check: q.literal(true) })),
    },
});
const read = s.functionSignature({ parameters: {}, returnType: s.string() });
const run = s.actionType({ parameters: {}, returnType: s.string() });
const reporting = s.ontology({
    id: "reporting",
    user: s.string(),
    functions: { getZone: read, plain: read },
    actionTypes: { asCaller: run, asInstaller: run },
    policy: {
        objects: { select: [] },
        actions: ["asCaller", "asInstaller"].map((actionType) => ({ actionType, check: q.literal(true) })),
        functions: ["getZone", "plain"].map((name) => ({ function: name, check: q.literal(true) })),
    },
});
const source = implementation(preferences);
const localized = { javascript: "report", mode: "effect", imports: { preferences: options } } as const;
const report = implementation(reporting, {
    functions: {
        getZone: { run: { javascript: "report" }, imports: { zone: s.string() } },
        plain: { javascript: "report" },
    },
    actionTypes: { asCaller: localized, asInstaller: { ...localized, runAs: "alice" } },
});
const assembly = module({
    imports: { id: s.string() },
    build({ id }, { object }) {
        const record = object(source, "Preference", { id, settings: { zone: "London", languages: ["en"] } });
        const current = getObject(source, "Preference", record.id);
        const results = provide(report, { zone: current.settings.zone, preferences: record.settings });
        return { app: compose({ id: "local", imports: { source, results } }) };
    },
});
it("separates assembly ownership, type checks nested bindings and verifies the serialized dependency", () => {
    const a = provide(assembly, { id: "alice" });
    const b = provide(assembly, { id: "bob" });
    const graph = build(a.app);
    expect(encodeGraph(graph)).not.toContain("bob");
    expect(encodeGraph(build(b.app))).not.toContain('"primaryKey":"alice"');
    expect(source).not.toHaveProperty("objects");
    const dependencies = Object.values(graph.nodes).flatMap((node) =>
        Object.values(node.imports).flatMap((edge) => (edge.source ? [edge.source] : []))
    );
    expect(dependencies.map((d) => d.path)).toEqual([["settings"], ["settings", "zone"]]);
    const invalid = structuredClone(graph);
    const dependency = Object.values(invalid.nodes).find((n) => n.imports.zone)?.imports.zone?.source;
    Object.assign(dependency!, { path: ["settings", "languages"] });
    expect(() => decodeGraph(encodeGraph(invalid))).toThrow(/property/);
    const zone = getObject(source, "Preference", "alice").settings.zone;
    const handler = implementation(reporting, {
        functions: {
            getZone: {
                imports: { zone: s.string() },
                run: (_, { env }) => {
                    expectTypeOf(env.zone).toEqualTypeOf<string>();
                    return env.zone;
                },
            },
            plain: () => "",
        },
        actionTypes: {
            asCaller: {
                mode: "effect",
                imports: { preferences: options },
                run: (_, { env }) => {
                    expectTypeOf(env.preferences.zone).toEqualTypeOf<string>();
                    return env.preferences.zone;
                },
            },
            asInstaller: { mode: "effect", run: () => "" },
        },
    });
    const caller = adapter(reporting, { imports: { zone: s.string() }, run: "timezone" });
    expect(() => build(provide(caller, { zone }))).not.toThrow();
    if (false) {
        // @ts-expect-error A key must match the declared primary key.
        getObject(source, "Preference", 123);
        // @ts-expect-error Unknown structured property.
        getObject(source, "Preference", "abc").settings.notFound;
        // @ts-expect-error A scalar dependency cannot satisfy a structured input.
        provide(handler, { preferences: zone });
        // @ts-expect-error Adapters take the same typed field selectors.
        provide(caller, { zone: getObject(source, "Preference", "abc").settings.languages });
    }
    expect(() =>
        provide(
            module({
                build(_, { object }) {
                    object(source, "Preference", { id: "alice", settings: { zone: "Paris", languages: [] } });
                    return { other: implementation(reporting) };
                },
            })
        )
    ).toThrow(/reachable/);
});

it.live(
    "selected inputs follow the current policy of the effective user and never leak into sibling handlers",
    () =>
        Effect.gen(function* () {
            const graph = decodeGraph(encodeGraph(build(provide(assembly, { id: "alice" }).app)));
            const trace: unknown[] = [];
            const guest = guestAction((_, { env }) => {
                trace.push(Object.keys(env));
                return Reflect.get(env.preferences!, "zone");
            });
            const site = yield* authenticatedHost({
                loadJavaScript: () =>
                    Effect.succeed({
                        getZone: (_: {}, { env }: { env: Record<string, unknown> }) => {
                            trace.push(Object.keys(env));
                            return env.zone;
                        },
                        plain: (_: {}, { env }: { env: Record<string, unknown> }) =>
                            Object.keys(env).join(","),
                        asCaller: guest,
                        asInstaller: guest,
                    }),
            });
            yield* site.deploy("settings", graph, session("alice"));
            const ref = yield* site.bind("settings", provide(assembly, { id: "alice" }).app.ontology);
            const alice = (yield* ref.get({ user: "alice" })).backend;
            const bob = (yield* ref.get({ user: "bob" })).backend;
            expect(yield* alice.executeFunction("getZone", {})).toBe("London");
            expect(yield* bob.executeFunction("plain", {})).toBe("");
            expect(yield* Effect.isFailure(bob.executeFunction("getZone", {}))).toBe(true);
            expect(
                yield* Effect.isFailure(bob.applyAction({ id: "denied", name: "asCaller", parameters: {} }))
            ).toBe(true);
            expect(
                (yield* bob.applyAction({ id: "admin", name: "asInstaller", parameters: {} })).result
            ).toBe("London");
            yield* alice.applyAction({
                id: "edit",
                name: "change",
                parameters: { target: "alice", settings: { zone: "Paris", languages: ["fr"] } },
            });
            expect(yield* alice.executeFunction("getZone", {})).toBe("Paris");
            expect(
                (yield* alice.applyAction({ id: "updated", name: "asCaller", parameters: {} })).result
            ).toBe("Paris");
            yield* alice.applyAction({ id: "delete", name: "remove", parameters: { target: "alice" } });
            expect(yield* Effect.isFailure(alice.executeFunction("getZone", {}))).toBe(true);
            expect(trace).toEqual([["zone"], ["preferences"], ["zone"], ["preferences"]]);
        }).pipe(Effect.provide(platform))
);
