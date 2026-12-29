import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { egressProvider } from "@party-stack/ontology-host";
import { makeHost } from "@party-stack/ontology-host";
import { schema as s } from "@party-stack/ontology-spec";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { bundleDeployment } from "./bundle.js";
import { loadTrustedJavaScript } from "./module-node.js";
import { adapter, build, decodeGraph, encodeGraph, verifyGraph, lockfile, provide, proxy } from "./module.js";

const directory = s.ontology({
    id: "directory",
    user: s.string(),
    objectTypes: { Entry: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
});

test("an inline provider must be packaged rather than serialized as a closure", () => {
    const binding = adapter(directory, ({ ontology, context }) =>
        Effect.succeed(
            makeOntologyBackend({
                name: "inline",
                ir: ontology,
                sourceId: String(context.user),
                supportsIdempotency: false,
                scan: () => Effect.succeed({ rows: [], complete: true }),
                executeFunction: () => Effect.void,
                applyAction: () => Effect.die("read only"),
            })
        )
    );
    expect(() => build(binding)).toThrow("bundleDeployment");
});

test("a graph verifies and pins a self-contained adapter, then opens it against each caller", async () => {
    const dir = await mkdtemp(resolve(import.meta.dirname, "../.test-package-"));
    try {
        const entry = resolve(dir, "app.ts");
        await writeFile(
            entry,
            [
                'import {provide,proxy,egress} from "@party-stack/ontology/module";',
                'import driver from "./driver.js";',
                'export default provide(proxy(driver.ontology),{upstream:provide(driver,{service:egress("clock",{pathPrefix:"/api"})})});',
            ].join("\n")
        );
        await writeFile(
            resolve(dir, "driver.ts"),
            [
                'import {adapter} from "@party-stack/ontology/module";',
                'import * as s from "@party-stack/ontology/schema";',
                'import {makeOntologyBackend} from "@party-stack/ontology-backend";',
                'import {Effect} from "effect";',
                'const excluded="NEVER_PACKAGE_THIS";',
                'const contract=s.ontology({id:"directory",user:s.string(),objectTypes:{Entry:s.objectType({primaryKey:"id",properties:{id:s.string()}})}});',
                'const format=(user)=>"reader-"+user;',
                "export default adapter(contract,({ontology,context,egress,env})=>Effect.sync(()=>{",
                '  return makeOntologyBackend({name:"directory",ir:ontology,sourceId:"directory",supportsIdempotency:false,',
                "    scan:()=>Effect.scoped(Effect.gen(function*(){",
                "      const api=yield* egress.open(env.service);",
                '      if(!(yield* Effect.isFailure(egress.open({...env.service}))) || !(yield* Effect.isFailure(api.fetch("/private")))) throw new Error("unexpected grant");',
                '      const response=yield* api.fetch("/api/me");',
                "      const id=format(yield* Effect.promise(()=>response.text()));",
                "      if(id!==format(context.user))throw new Error('wrong caller');",
                "      return {rows:[{key:id,value:{id}}],complete:true};})),",
                '    applyAction:()=>Effect.die("read only"),executeFunction:()=>Effect.void});',
                '}),{egress:["service"]});',
            ].join("\n")
        );
        const graph = await Effect.runPromise(bundleDeployment(entry));
        if (!("nodes" in graph)) throw new Error("Expected graph");
        const [artifact] = Object.keys(graph.artifacts!);
        if (!artifact) throw new Error("Missing artifact");
        const source = graph.artifacts![artifact]!;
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
                    const destinations = {
                        clock: {
                            version: "1",
                            origin: "https://directory.example",
                            fetch: (
                                request: Request,
                                { principal }: { principal: Readonly<Record<string, unknown>> }
                            ) =>
                                Effect.sync(() => {
                                    expect(request.url).toBe("https://directory.example/api/me");
                                    const user = String(principal.user);
                                    callers.push(user);
                                    return new Response(user);
                                }),
                        },
                    };
                    const host = yield* makeHost({
                        loadJavaScript: load,
                        providers: [egressProvider("clock", destinations.clock)],
                    });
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
                        const results = yield* reader.backend.query(objectSubset("Entry"));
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
                        providers: [egressProvider("clock", destinations.clock)],
                    });
                    const reader = yield* (yield* restarted.bind("directory", directory)).get({
                        user: "lin",
                    });
                    expect((yield* reader.backend.query(objectSubset("Entry"))).rows[0]!.key).toBe(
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
