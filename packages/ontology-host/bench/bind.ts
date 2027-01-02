import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
// After building the package, run node packages/ontology-host/bench/bind.ts.
// This isolates binding costs from database queries, transport and provider startup.
import { adapter, implementOntology, provide, schema as s } from "@party-stack/ontology-spec";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { functionProvider, adapterProvider } from "../src/index.js";

// Type-check against source before the first build. Measure the same compiled entry as consumers.
const { providerEnvironment }: typeof import("../src/projection.js") = await import(
    new URL("../lib/projection.js", import.meta.url).href
);
const { makeHost }: typeof import("../src/index.js") = await import(
    new URL("../lib/index.js", import.meta.url).href
);

for (const [types, fields] of [
    [1, 4],
    [14, 32],
    [45, 40],
] as const) {
    const properties = Object.fromEntries(Array.from({ length: fields }, (_, j) => ["f" + j, s.string()]));
    const context = {
        type: s.struct({ tenant: s.string(), site: s.integer() }),
    };
    const ontology = s.ontology({
        id: "catalog",
        user: s.string(),
        context,
        objectTypes: Object.fromEntries(
            Array.from({ length: types }, (_, i) => [
                "Row" + i,
                s.objectType({ primaryKey: "f0", properties }),
            ])
        ),
    });
    const source = adapter(ontology, "catalog");
    const release = build(source);
    const app = implementOntology(
        s.ontology({
            id: "app",
            user: s.string(),
            context,
            functions: { inspect: s.functionSignature({ parameters: {}, returnType: s.string() }) },
        }),
        {
            imports: { catalog: ontology },
            functions: { inspect: { external: "inspect", version: "1" } },
        }
    );
    const lookups: number[] = [];
    const inspect = () =>
        Effect.gen(function* () {
            const start = performance.now();
            const { env } = yield* providerEnvironment(app);
            lookups.push(performance.now() - start);
            return env.catalog.ontology;
        });
    function report(mode: string, times: number[]) {
        times.sort((a, b) => a - b);
        console.log({ types, fields, mode, medianMs: times[49]!.toFixed(3), p95Ms: times[94]!.toFixed(3) });
    }
    const backend = makeOntologyBackend({
        ir: ontology,
        name: "example",
        sourceId: "example",
        supportsIdempotency: false,
        execute: objectExecutor(() => Effect.die("Unexpected scan")),
        applyAction: () => Effect.die("Unexpected action"),
        executeFunction: () => Effect.die("Unexpected function"),
    });
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost({
                    providers: [
                        functionProvider("inspect", { version: "1", run: inspect }),
                        adapterProvider("catalog", { version: "1", open: () => Effect.succeed(backend) }),
                    ],
                });
                yield* host.deploy("catalog", release);
                const catalog = yield* host.bind("catalog", ontology);
                const open = (user: string, site: number) =>
                    Effect.scoped(catalog.get({ tenant: "a", user, site }));
                for (let i = 0; i < 3; i++) yield* open("me", i);
                for (const mode of ["same caller", "different callers"]) {
                    const latencies: number[] = [];
                    for (let i = 0; i < 100; i++) {
                        const start = performance.now();
                        yield* open(mode === "same caller" ? "me" : "u" + i, i);
                        latencies.push(performance.now() - start);
                    }
                    report(mode, latencies);
                }
                yield* host.deploy("app", build(provide(app, { catalog: source })));
                const root = yield* host.bind("app", app.ontology);
                const view = yield* root.get({ tenant: "a", user: "me", site: 1 });
                for (let i = 0; i < 101; i++) {
                    const result = yield* view.backend.executeFunction("inspect", {});
                    if (result !== "catalog") throw new Error("Unexpected import");
                }
                report("warm providerEnvironment", lookups.slice(1));
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
}
