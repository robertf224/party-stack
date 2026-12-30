// Prepare the real guest bundle at test collection. The checks below time the
// installation and admission paths, independently of the nested Vite build.
import "./guestSource.js";
import { it } from "@effect/vitest";
import {
    adapter,
    adapterRelease,
    egress,
    implementation,
    installedAdapter,
    provide,
    replica,
    schema as s,
} from "@party-stack/ontology-spec";
import { createOntology, lookup } from "@party-stack/ontology-spec/program";
import { build, decodeGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { Platform, MemoryRuntime } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { expect } from "vite-plus/test";
import { authenticatedHost, session } from "./installation.fixture.js";

const directory = s.ontology({
    id: "directory",
    user: s.string(),
    objectTypes: {
        Person: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
    },
});
const inputs = { version: s.string(), api: egress({ methods: ["GET"], pathPrefix: "/directory" }) };
const slot = installedAdapter(directory, { imports: inputs });
const app = s.ontology({
    id: "app",
    user: s.string(),
    objectTypes: {
        Account: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), api: s.egressReference("network") },
        }),
        Source: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), data: s.ontologyReference(directory) },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        enroll: s.actionType({
            parameters: { id: s.string(), api: s.egressReference("network") },
            program: (p) => [createObject("Account", p)],
        }),
        add: s.actionType({
            parameters: {
                account: objectReference("Account"),
                version: s.string(),
                implementation: adapterRelease(),
            },
            program: ({ account, version, implementation }) => [
                createObject("Source", {
                    id: version,
                    data: createOntology(slot, { api: lookup(account).api, version, implementation }),
                }),
            ],
        }),
    }),
});
const catalog = (version = "1.0.0") =>
    decodeGraph(
        encodeGraph(
            build(
                provide(implementation(app, { version }), {
                    directory: provide(replica(directory), { upstream: slot }),
                    network: egress("https://example.org"),
                })
            )
        )
    );
const code = { javascript: "export default () => {}" };
const vendor = build(adapter(directory, code, { imports: inputs }));
const installer = session("admin");
const target = { ...installer, for: { deployment: "directory-app", adapter: "directory" } };
const platform = Platform.layer(MemoryRuntime.layer, {
    executor: {
        inspect: () => Effect.succeed(["default"]),
        invoke: () => Effect.die("A deployment operation cannot invoke adapter handlers."),
        stream: () => Stream.die("unexpected stream"),
    },
    egress: { version: "1", allow: ["https://example.org"], fetch: () => Effect.die("unexpected fetch") },
});
it.effect(
    "approval checks the exact imports and contract of a packaged upstream before it can receive a grant",
    () =>
        Effect.gen(function* () {
            const host = yield* authenticatedHost();
            yield* host.deploy("directory-app", catalog(), installer);
            const other = session("other");
            expect((yield* Effect.flip(host.plan("acme", vendor, { ...other, for: target.for }))).kind).toBe(
                "Forbidden"
            );
            expect(yield* Effect.isFailure(host.plan("acme", vendor, installer))).toBe(true);
            for (const invalid of [
                build(adapter("directory", code, { imports: inputs })),
                build(adapter(s.ontology({ id: "directory" }), code, { imports: inputs })),
                build(adapter(directory, code, { imports: { ...inputs, version: s.integer() } })),
                build(
                    adapter(directory, code, {
                        imports: {
                            ...inputs,
                            api: egress({ methods: ["GET", "POST"], pathPrefix: "/directory" }),
                        },
                    })
                ),
                build(
                    adapter(directory, code, {
                        imports: { ...inputs, api: egress({ methods: ["GET"], pathPrefix: "/" }) },
                    })
                ),
                build(adapter(directory, code, { imports: { ...inputs, implementation: adapterRelease() } })),
                build(adapter(directory, code, { imports: { api: inputs.api } })),
            ]) {
                expect((yield* Effect.flip(host.plan("acme", invalid, target))).kind).toBe(
                    "InvalidConfiguration"
                );
            }
            const plan = yield* host.plan("acme", vendor, target);
            expect(plan.for).toMatchObject({ ...target.for, generation: 1 });
            yield* host.deploy(plan, installer);
            expect(yield* Effect.isFailure(host.bind("acme", directory))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(platform))
);
it.effect("an approved adapter cannot cross consumers and a reviewed plan expires with its consumer", () =>
    Effect.gen(function* () {
        const host = yield* authenticatedHost();
        const graph = catalog();
        yield* host.deploy("directory-app", graph, installer);
        yield* host.deploy("unrelated", graph, installer);
        const pin = yield* host.deploy("acme", vendor, target);
        const { name, release, generation } = pin;
        const claim = (deployment: string, version = generation) =>
            Effect.gen(function* () {
                const view = yield* (yield* host.bind(deployment, app)).get({ user: "person" });
                yield* view.backend.applyAction({
                    id: "new",
                    name: "enroll",
                    parameters: { id: "acct", api: { egress: "network" } },
                });
                yield* view.backend.applyAction({
                    id: "example",
                    name: "add",
                    parameters: {
                        account: "acct",
                        version: "v1",
                        implementation: { name, release, generation: version },
                    },
                });
            });
        expect(yield* Effect.isFailure(claim("unrelated"))).toBe(true);
        expect(yield* Effect.isFailure(claim("directory-app", generation + 1))).toBe(true);
        yield* claim("directory-app");
        const next = yield* host.plan("next", vendor, target);
        yield* host.deploy("directory-app", catalog("1.0.1"), installer);
        expect((yield* Effect.flip(host.deploy(next, installer))).kind).toBe("ViewReplaced");
        expect(yield* Effect.isFailure(host.current("next"))).toBe(true);
        expect((yield* host.deploy("acme", vendor, target)).generation).toBe(generation + 1);
    }).pipe(Effect.scoped, Effect.provide(platform))
);
it.effect("even an authenticated installation cannot opt into loading customer code in the host", () =>
    Effect.gen(function* () {
        const host = yield* authenticatedHost({ loadJavaScript: () => Effect.die("trusted loader called") });
        expect((yield* Effect.flip(host.plan("directory-app", catalog(), installer))).kind).toBe(
            "InvalidConfiguration"
        );
        expect((yield* Effect.flip(host.deploy("acme", vendor, target))).kind).toBe("InvalidConfiguration");
    }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
