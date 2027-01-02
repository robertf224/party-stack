import { it } from "@effect/vitest";
import {
    compose,
    getObject,
    owned,
    requirements,
    implementOntology,
    provide,
    schema as s,
    adapter,
} from "@party-stack/ontology-spec";
import { deleteObject, updateObject } from "@party-stack/ontology-spec/program";
import * as q from "@party-stack/ontology-spec/query/ir";
import {
    build,
    guestAction,
    module,
    encodeGraph,
    decodeGraph,
    lockfile,
} from "@party-stack/ontology-storage/module";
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
const source = implementOntology(preferences);
const localized = { javascript: "report", mode: "effect", imports: { preferences: options } } as const;
const report = implementOntology(reporting, {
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
    const handler = implementOntology(reporting, {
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
                    return { other: implementOntology(reporting) };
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

const configured = module({
    imports: { settings: options },
    build({ settings }) {
        const bound = provide(report, { zone: settings.zone });
        return { reports: provide(bound, { preferences: settings }) };
    },
});

it("pins public values independently of packaged code and validates every decoded slot", () => {
    const settings = { zone: "New York", languages: ["en"] };
    const { reports } = provide(configured, { settings });
    settings.languages.push("es");
    expect(requirements(reports)).toEqual([]);
    const graph = decodeGraph(encodeGraph(build(reports)));
    expect(graph.nodes[graph.root]?.constants?.values).toEqual({
        zone: "New York",
        preferences: { zone: "New York", languages: ["en"] },
    });
    expect(graph.nodes[graph.root]?.imports).toEqual({});
    const local = owned(compose({ id: "local", imports: { reports } }));
    const combined = build(local);
    expect(combined.nodes[combined.root]?.constants).toEqual(graph.nodes[graph.root]?.constants);
    const changed = provide(configured, { settings }).reports;
    expect(Object.keys(build(changed).releases)).toEqual(Object.keys(graph.releases));
    expect(() => build(changed, { lock: lockfile(graph) })).toThrow(/lockfile/);
    const modified = structuredClone(graph);
    Object.assign(modified.nodes[modified.root]!.constants!.values, { preferences: { zone: "en" } });
    expect(() => encodeGraph(modified)).toThrow(/input values/);
    // Caller-provided JSON cannot bypass the declaration, even via an adapter.
    const restricted = adapter(reporting, { imports: { region: s.oneOf(["us", "eu"]) }, run: "lookup" });
    const injected = adapter(reporting, {
        imports: { data: s.struct({ token: s.encrypted(s.string()) }) },
        run: "lookup",
    });
    expect(() => build(provide(injected, { data: { token: "secret" as never } }))).toThrow(/constant/);
    // @ts-expect-error The install form and implementation both require the declared literal.
    expect(() => build(provide(restricted, { region: "x" }))).toThrow(/input values/);
    if (false) {
        // @ts-expect-error A literal cannot override the scalar type.
        provide(report, { zone: 123 });
        // @ts-expect-error Type-check nested list items in structured imports.
        provide(report, { preferences: { zone: "UTC", languages: [true] } });
    }
});

it.live("declared constants reach only their handler, including service actions", () =>
    Effect.gen(function* () {
        const { reports } = provide(configured, { settings: { zone: "UTC", languages: ["en"] } });
        const graph = decodeGraph(encodeGraph(build(reports)));
        const guest = guestAction((_, { env }) => {
            expect(Object.keys(env)).toEqual(["preferences"]);
            expect(env.preferences).toEqual({ zone: "UTC", languages: ["en"] });
            return Reflect.get(env.preferences!, "zone");
        });
        const site = yield* authenticatedHost({
            loadJavaScript: () =>
                Effect.succeed({
                    getZone: (_: {}, { env }: { env: Record<string, unknown> }) => {
                        expect(Object.keys(env)).toEqual(["zone"]);
                        return env.zone;
                    },
                    plain: (_: {}, { env }: { env: Record<string, unknown> }) => Object.keys(env).join(","),
                    asCaller: guest,
                    asInstaller: guest,
                }),
        });
        yield* site.deploy("reports", graph, session("alice"));
        const ref = yield* site.bind("reports", reporting);
        const bob = (yield* ref.get({ user: "bob" })).backend;
        expect(yield* bob.executeFunction("getZone", {})).toBe("UTC");
        expect(yield* bob.executeFunction("plain", {})).toBe("");
        for (const name of ["asCaller", "asInstaller"])
            expect((yield* bob.applyAction({ id: name, name, parameters: {} })).result).toBe("UTC");
    }).pipe(Effect.provide(platform))
);
