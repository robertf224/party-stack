import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { objectExecutor, readObjects, makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost } from "@party-stack/ontology-host";
import { type EgressReference, schema as s } from "@party-stack/ontology-spec";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect, expectTypeOf, test } from "vite-plus/test";
import { bundleDeployment } from "./bundle.js";
import { loadTrustedJavaScript } from "./module-node.js";
import { adapter, build, decodeGraph, encodeGraph, verifyGraph, lockfile, provide, proxy } from "./module.js";

const directory = s.ontology({
    id: "directory",
    user: s.string(),
    objectTypes: { Entry: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
});

test("an inline provider must be packaged rather than serialized as a closure", () => {
    const binding = adapter(directory, ({ definition: ontology, user }) =>
        Effect.succeed(
            makeOntologyBackend({
                name: "inline",
                ir: ontology,
                sourceId: String(user),
                supportsIdempotency: false,
                execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
                executeFunction: () => Effect.void,
                applyAction: () => Effect.die("read only"),
            })
        )
    );
    expect(() => build(binding)).toThrow("bundleDeployment");
});

test("a named dynamic adapter infers its handler environment from the declared imports", () => {
    const crm = adapter({
        imports: { api: s.egressReference(), region: s.string() },
        run: ({ env }) => {
            expectTypeOf<keyof typeof env>().toEqualTypeOf<"api" | "region">();
            expectTypeOf(env.api).toEqualTypeOf<EgressReference<"api">>();
            expectTypeOf(env.region).toEqualTypeOf<string>();
            return Effect.die("test");
        },
    });
    expect(() => build({ exports: { crm } })).toThrow("bundleDeployment");
});

test("a named package bundles the right handler for each adapter overload", async () => {
    const dir = await mkdtemp(resolve(import.meta.dirname, "../.test-package-"));
    try {
        const entry = resolve(dir, "app.ts");
        await writeFile(
            entry,
            [
                'import {adapter} from "@party-stack/ontology/module";',
                'import * as s from "@party-stack/ontology/schema";',
                "const options = { imports: { api: s.egressReference() } };",
                'const open = ({env}) => "first-" + env.api.egress;',
                "const crm = adapter({run:open,imports:options.imports});",
                'export default {exports: {crm, "shared-catalog": adapter("books", () => "second")}};',
            ].join("\n")
        );
        const graph = await Effect.runPromise(bundleDeployment(entry));
        if (!("nodes" in graph) || !graph.outputs) throw new Error("Expected a named package");
        const crm = graph.nodes[graph.outputs.crm!]!;
        expect(crm.parameters?.imports.map((field) => field.name)).toEqual(["api"]);
        for (const [name, id, result] of [
            ["crm", "crm", "first-api"],
            ["shared-catalog", "books", "second"],
        ] as const) {
            const impl = graph.nodes[graph.outputs[name]!]!.implementation;
            if (impl.kind !== "adapter" || !("artifact" in impl)) throw new Error("Expected adapter");
            expect(impl.ontology.id).toBe(id);
            const loaded = await Effect.runPromise(
                loadTrustedJavaScript({
                    kind: "adapter",
                    id: impl.artifact,
                    source: graph.artifacts![impl.artifact]!,
                })
            );
            const open = loaded.default as (request: { env: { api: { egress: string } } }) => string;
            expect(open({ env: { api: { egress: "api" } } })).toBe(result);
        }
    } finally {
        await rm(dir, { force: true, recursive: true });
    }
});

test("a graph verifies and pins a self-contained adapter, then opens it against each caller", async () => {
    const dir = await mkdtemp(resolve(import.meta.dirname, "../.test-package-"));
    try {
        const entry = resolve(dir, "app.ts");
        await writeFile(
            entry,
            [
                'import {provide,proxy} from "@party-stack/ontology/module";',
                'import driver from "./driver.js";',
                "export default provide(proxy(driver.ontology),{upstream:driver});",
            ].join("\n")
        );
        await writeFile(
            resolve(dir, "driver.ts"),
            [
                'import {provide,adapter,egress} from "@party-stack/ontology/module";',
                'import * as s from "@party-stack/ontology/schema";',
                'import {makeOntologyBackend,objectExecutor} from "@party-stack/ontology-backend";',
                'import {Effect} from "effect";',
                'const excluded="NEVER_PACKAGE_THIS";',
                'const contract=s.ontology({id:"directory",user:s.string(),objectTypes:{Entry:s.objectType({primaryKey:"id",properties:{id:s.string()}})}});',
                'const format=(user)=>"reader-"+user;',
                "export default provide(adapter(contract,{imports:{service:s.egressReference()},run:input=>Effect.sync(()=>{",
                "  const {definition:ontology,user,egress,env}=input;",
                '  if(Object.keys(input).sort().join(",")!=="definition,egress,env,open,parentObject,session,user")throw Error("unexpected host authority");',
                '  return makeOntologyBackend({name:"directory",ir:ontology,sourceId:"directory",supportsIdempotency:false,',
                "    execute:objectExecutor(()=>Effect.scoped(Effect.gen(function*(){",
                "      const api=yield* egress.open(env.service);",
                '      if(!(yield* Effect.isFailure(egress.open({...env.service}))) || !(yield* Effect.isFailure(api.fetch("/private")))) throw new Error("unexpected grant");',
                '      const response=yield* api.fetch("/api/me?name="+encodeURIComponent(user));',
                "      const id=format(yield* Effect.promise(()=>response.text()));",
                "      if(id!==format(user))throw new Error('wrong caller');",
                "      return {rows:[{key:id,value:{id}}],complete:true};}))),",
                '    applyAction:()=>Effect.die("read only"),executeFunction:()=>Effect.void});',
                '})}),{service:egress("https://directory.example",{pathPrefix:"/api"})});',
            ].join("\n")
        );
        const graph = await Effect.runPromise(bundleDeployment(entry));
        if (!("nodes" in graph)) throw new Error("Expected graph");
        const [artifact] = Object.keys(graph.artifacts!);
        if (!artifact) throw new Error("Missing artifact");
        const source = graph.artifacts![artifact]!;
        if (typeof source !== "string") throw new Error("Expected plain JavaScript.");
        expect(source).not.toContain("NEVER_PACKAGE_THIS");
        const serialized = encodeGraph(graph);
        expect(() => verifyGraph({ ...graph, artifacts: { [artifact]: source + " " } })).toThrow(
            "invalid adapter"
        );
        expect(() => verifyGraph({ ...graph, artifacts: undefined })).toThrow();
        expect(() => verifyGraph({ ...graph, artifacts: { ...graph.artifacts, extra: source } })).toThrow(
            "Unreferenced"
        );
        const changed = provide(proxy(directory), {
            upstream: adapter(directory, { javascript: source + " " }),
        });
        expect(() => build(changed, { lock: lockfile(graph) })).toThrow("lockfile");
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const isolated = yield* makeHost();
                    expect(yield* Effect.isFailure(isolated.plan("directory", graph))).toBe(true);
                    const loads: string[] = [];
                    const load: typeof loadTrustedJavaScript = (item) => {
                        loads.push(item.kind);
                        return loadTrustedJavaScript(item);
                    };
                    const callers: string[] = [];
                    const network = {
                        version: "1",
                        allow: ["https://directory.example"],
                        fetch: (request: Request) =>
                            Effect.sync(() => {
                                const url = new URL(request.url);
                                expect(url.origin + url.pathname).toBe("https://directory.example/api/me");
                                const user = url.searchParams.get("name")!;
                                callers.push(user);
                                return new Response(user);
                            }),
                    };
                    const host = yield* makeHost({
                        loadJavaScript: load,
                    }).pipe(Effect.updateService(Platform, (p) => ({ ...p, egress: network })));
                    const plan = yield* host.plan("directory", decodeGraph(serialized));
                    expect(loads).toEqual([]);
                    expect(plan.nodes.find((n) => n.adapter)?.adapter).toEqual({
                        artifact,
                        export: "default",
                    });
                    expect(JSON.stringify(plan)).not.toContain(source.slice(0, 60));
                    const deployed = yield* host.deploy(plan);
                    expect(deployed.adapters).toBeUndefined();
                    expect(loads).toEqual(["adapter"]);
                    const site = yield* host.bind("directory", directory);
                    for (const user of ["ada", "grace", "ada"]) {
                        const reader = yield* site.get({ user });
                        const results = yield* readObjects(reader.backend, objectSubset("Entry"));
                        expect(results.rows).toEqual([
                            { key: "reader-" + user, value: { id: "reader-" + user } },
                        ]);
                    }
                    const invalid = provide(proxy(directory), {
                        upstream: adapter(directory, { javascript: "export default 4" }),
                    });
                    expect(yield* Effect.isFailure(host.deploy("directory", build(invalid)))).toBe(true);
                    expect((yield* host.current("directory"))?.release).toBe(graph.id);
                    const restarted = yield* makeHost({
                        loadJavaScript: load,
                    }).pipe(Effect.updateService(Platform, (p) => ({ ...p, egress: network })));
                    const reader = yield* (yield* restarted.bind("directory", directory)).get({
                        user: "lin",
                    });
                    expect((yield* readObjects(reader.backend, objectSubset("Entry"))).rows[0]!.key).toBe(
                        "reader-lin"
                    );
                    expect(callers).toEqual(["ada", "grace", "ada", "lin"]);
                }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
            )
        );
    } finally {
        await rm(dir, { force: true, recursive: true });
    }
}, 20000);
