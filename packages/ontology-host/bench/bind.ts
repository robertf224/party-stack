// After building the package, run node packages/ontology-host/bench/bind.ts.
// This isolates binding costs from database queries, transport and provider startup.
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { defineModule, schema as s } from "@party-stack/ontology-spec";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect } from "effect";

// Type-check against source before the first build. Measure the same compiled entry as consumers.
const { makeHost }: typeof import("../src/index.js") = await import(
    new URL("../lib/index.js", import.meta.url).href
);

for (const [types, fields] of [
    [1, 4],
    [14, 32],
    [45, 40],
] as const) {
    const properties = Object.fromEntries(Array.from({ length: fields }, (_, j) => ["f" + j, s.string()]));
    const ontology = s.ontology({
        id: "catalog",
        context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
        objectTypes: Object.fromEntries(
            Array.from({ length: types }, (_, i) => [
                "Row" + i,
                s.objectType({ primaryKey: "f0", properties }),
            ])
        ),
    });
    const contract = { ontology, params: { site: s.integer() } };
    const release = build(
        defineModule({ ...contract, key: ["tenant"], provider: { name: "example", version: "1" } })
    );
    const backend = makeOntologyBackend({
        ir: ontology,
        name: "example",
        sourceId: "example",
        supportsIdempotency: false,
        scan: () => Effect.die("Unexpected scan"),
        applyAction: () => Effect.die("Unexpected action"),
        executeFunction: () => Effect.die("Unexpected function"),
    });
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost({
                    authorize: () => Effect.succeed(true),
                    providers: { example: { version: "1", open: () => Effect.succeed(backend) } },
                });
                yield* host.deploy("catalog", release);
                const catalog = yield* host.bind("catalog", contract);
                const open = (user: string, site: number) =>
                    Effect.scoped(catalog.get({ tenant: "a", user }, { site }));
                for (let i = 0; i < 3; i++) yield* open("me", i);
                for (const mode of ["same caller", "different callers"]) {
                    const latencies: number[] = [];
                    for (let i = 0; i < 100; i++) {
                        const start = performance.now();
                        yield* open(mode === "same caller" ? "me" : "u" + i, i);
                        latencies.push(performance.now() - start);
                    }
                    latencies.sort((a, b) => a - b);
                    console.log({
                        types,
                        fields,
                        mode,
                        medianMs: latencies[49]!.toFixed(3),
                        p95Ms: latencies[94]!.toFixed(3),
                    });
                }
            })
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
    );
}
