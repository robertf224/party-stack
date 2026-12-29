import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { egressProvider } from "@party-stack/ontology-host";
import { makeHost } from "@party-stack/ontology-host";
import { schema as s } from "@party-stack/ontology-spec";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { bundleDeployment, bundleModule } from "./bundle.js";
import { loadTrustedJavaScript, localTarget } from "./module-node.js";
import {
    build as buildGraph,
    buildModule,
    implementation,
    exportedOntology,
    resolveRelease,
} from "./module.js";

test("standalone installation rejects unresolved imports and row targets", async () => {
    const library = s.ontology({ id: "library" });
    const pending = [
        buildModule({ ontology: s.ontology({ id: "app" }), imports: { library } }),
        buildModule({
            ontology: s.ontology({
                id: "app",
                functions: { get: s.functionSignature({ parameters: {}, returnType: s.string() }) },
            }),
            functions: { get: { javascript: "export const get = () => 'ok'" } },
            egress: { get: ["api"] },
        }),
        buildModule({
            ontology: s.ontology({
                id: "app",
                objectTypes: {
                    Account: s.objectType({
                        primaryKey: "id",
                        properties: { id: s.string(), directory: s.egressReference() },
                    }),
                },
            }),
        }),
        buildModule({
            ontology: s.ontology({
                id: "reader",
                objectTypes: {
                    Entry: s.objectType({
                        primaryKey: "id",
                        properties: { id: s.string(), book: s.ontologyReference(library) },
                    }),
                },
            }),
        }),
    ];
    const directory = await mkdtemp(resolve(import.meta.dirname, "../.test-deploy-"));
    try {
        const target = localTarget({ owner: "test", namespace: "app", dataDirectory: directory });
        for (const release of pending) {
            await expect(
                Effect.runPromise(
                    Effect.scoped(target.deploy(release)).pipe(
                        Effect.provide(Platform.layer(MemoryRuntime.layer))
                    )
                )
            ).rejects.toThrow(/unresolved/i);
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

const tasks = s.ontology({
    functions: {
        label: s.functionSignature({ parameters: { priority: s.integer() }, returnType: s.string() }),
    },
});
test("module implementations receive the ontology's types", () => {
    const example = implementation({
        ontology: tasks,
        functions: { label: ({ priority }) => priority.toFixed() },
    });
    expect(example.functions.label({ priority: 7 })).toBe("7");
    // @ts-expect-error labels return strings
    implementation({ ontology: tasks, functions: { label: ({ priority }) => priority } });
    // @ts-expect-error no such parameter
    implementation({ ontology: tasks, functions: { label: ({ missing }) => String(missing) } });
});

test("the source build bundles just the code each handler reaches and rejects dynamic captures", async () => {
    const directory = await mkdtemp(resolve(import.meta.dirname, "../.test-bundle-"));
    try {
        const path = resolve(directory, "module.ts");
        const write = (handler: string, kind = "const") =>
            writeFile(
                path,
                [
                    'import {implementation} from "@party-stack/ontology/module";',
                    'import * as s from "@party-stack/ontology/schema";',
                    'import { prefix } from "./prefix.js";',
                    'import other from "./other.js";',
                    'const ignored = "unrelated-data";',
                    'const { privateValue } = { privateValue: "dynamic" };',
                    kind + ' suffix = "!";',
                    "function format(n: number) {return prefix + n + suffix}",
                    "const signature = s.functionSignature({parameters:{priority:s.integer()},returnType:s.string()});",
                    'const ontology=s.ontology({id:"labels",context:{type:s.struct({tenant:s.string()})},functions:{label:signature,other:signature}});',
                    "export default implementation({ontology, functions:{label:" + handler + ", other}});",
                ].join("\n")
            );
        const build = () => Effect.runPromise(bundleModule(path));
        await writeFile(resolve(directory, "prefix.ts"), 'export const prefix="P"');
        await writeFile(
            resolve(directory, "other.ts"),
            'export default ({priority}:{priority:number})=>"second-"+priority'
        );
        await write("({priority})=>format(priority)");
        const first = await build();
        expect((await build()).id).toBe(first.id);
        expect(Object.values(first.artifacts)).toHaveLength(2);
        expect(Object.values(first.artifacts).join("")).not.toContain("unrelated-data");
        const refs = first.manifest.implementation.functions;
        const label = refs.label!;
        if (!label.artifact) throw new Error("Expected a bundled function");
        expect(first.artifacts[label.artifact]).not.toContain("second-");
        const loaded = await Effect.runPromise(
            loadTrustedJavaScript({
                kind: "function",
                id: label.artifact,
                source: first.artifacts[label.artifact]!,
            })
        );
        expect((loaded.default as (params: { priority: number }) => string)({ priority: 7 })).toBe("P7!");
        await Effect.runPromise(resolveRelease(first, { loadJavaScript: loadTrustedJavaScript }));
        await writeFile(resolve(directory, "prefix.ts"), 'export const prefix="Priority "');
        const next = await build();
        expect(next.manifest.revision).toEqual(first.manifest.revision);
        expect(next.manifest.implementation.functions.other).toEqual(refs.other);
        expect(next.manifest.implementation.functions.label).not.toEqual(label);
        // Deploy both bundles through the same public signature. Only the
        // label function is exported, and code changes keep the same address.
        const surface = { functions: ["label"] } as const;
        const packageGraph = (release: typeof first) =>
            buildGraph(implementation({ release, exports: surface }));
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const host = yield* makeHost({
                        loadJavaScript: loadTrustedJavaScript,
                    });
                    yield* host.deploy("labels", packageGraph(first));
                    const labels = yield* host.bind(
                        "labels",
                        exportedOntology(first.manifest.ontology, surface)
                    );
                    const before = yield* labels.get({ tenant: "one" });
                    const params = { priority: 7 };
                    expect(before.ir.functions.map((f) => f.name)).toEqual(["label"]);
                    expect(yield* before.backend.executeFunction("label", params)).toBe("P7!");
                    expect(yield* Effect.isFailure(before.backend.executeFunction("other", params))).toBe(
                        true
                    );
                    yield* host.deploy("labels", packageGraph(next), { expected: 1 });
                    const after = yield* labels.get({ tenant: "one" });
                    expect(after.backend.sourceId).toBe(before.backend.sourceId);
                    expect(yield* Effect.isFailure(before.backend.executeFunction("label", params))).toBe(
                        true
                    );
                    expect(yield* after.backend.executeFunction("label", params)).toBe("Priority 7!");
                })
            ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        );
        await write("({priority})=>format(priority)", "let");
        await expect(build()).rejects.toThrow();
        await write("() => privateValue");
        await expect(build()).rejects.toThrow("Only top-level constants");
        await write("() => 'a', ...{ label: () => 'b' }");
        await expect(build()).rejects.toThrow("Use static properties");
        await write("async () => import('./other.js')");
        await expect(build()).rejects.toThrow();
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 20000);

test("a packaged app resolves each nested module's inline functions from their own static scope", async () => {
    const directory = await mkdtemp(resolve(import.meta.dirname, "../.test-package-"));
    try {
        const header = [
            'import {implementation,provide,egress} from "@party-stack/ontology/module";',
            'import * as s from "@party-stack/ontology/schema";',
            'import { queryBuilder } from "@party-stack/ontology/query";',
        ];
        await writeFile(
            resolve(directory, "catalog.ts"),
            [
                ...header,
                'import {Effect} from "effect";',
                'const prefix="library-";',
                'const catalog=s.ontology({id:"catalog",objectTypes:{Book:s.objectType({primaryKey:"title",properties:{title:s.string()}})},functions:{label:s.functionSignature({parameters:{},returnType:s.string()})}});',
                'const books=queryBuilder<typeof catalog.Type>().from({b:"Book"});',
                "export default implementation({ontology:catalog,functions:{label:(_,{ontology})=>Effect.map(ontology.effect.query(books),rows=>prefix+rows.length)}});",
            ].join("\n")
        );
        const entry = resolve(directory, "index.ts");
        await writeFile(
            entry,
            [
                ...header,
                'import catalog from "./catalog.js";',
                'const prefix="public-";',
                'const books=queryBuilder<typeof catalog.ontology.Type>().from({b:"Book"});',
                'const ontology=s.ontology({id:"reader",user:s.string(),functions:{label:s.functionSignature({parameters:{},returnType:s.string()})}});',
                'const app=implementation({ontology,imports:{library:catalog.ontology},functions:{label:{imports:{api:egress("health",{pathPrefix:"/status"})},run:async (_,{env,context,ontology})=>{const lib=await ontology.open(env.library);const api=await ontology.egress.open(env.api);return prefix+context.user+(await lib.query(books)).length+await (await api.fetch("/status")).text()}}}});',
                "export default provide(app,()=>{const local=catalog;return {library:local}});",
            ].join("\n")
        );
        const graph = await Effect.runPromise(bundleDeployment(entry));
        if (!("nodes" in graph)) throw new Error("Expected graph");
        const releases = Object.values(graph.releases);
        expect(releases).toHaveLength(2);
        const child = releases.find((r) => r.manifest.ontology.id === "catalog")!;
        const parent = releases.find((r) => r.manifest.ontology.id === "reader")!;
        expect(Object.values(child.artifacts).join("")).not.toContain("public-");
        expect(Object.values(parent.artifacts).join("")).not.toContain("library-");
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const host = yield* makeHost({
                        loadJavaScript: loadTrustedJavaScript,
                        providers: [
                            egressProvider("health", {
                                version: "1",
                                origin: "https://health.example",
                                fetch: (request) =>
                                    Effect.succeed(
                                        new Response(
                                            request.url === "https://health.example/status"
                                                ? "-healthy"
                                                : "-wrong"
                                        )
                                    ),
                            }),
                        ],
                    });
                    yield* host.deploy("public", graph);
                    const view = yield* (yield* host.bind("public", parent.manifest.ontology)).get({
                        user: "me",
                    });
                    expect(yield* view.backend.executeFunction("label", {})).toBe("public-me0-healthy");
                    yield* host.deploy("private", buildGraph(child));
                    const view2 = yield* (yield* host.bind("private", child.manifest.ontology)).get({});
                    expect(yield* view2.backend.executeFunction("label", {})).toBe("library-0");
                })
            ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        );
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 30_000);

test("bundleDeployment compiles workflows, inline actions and pinned provider imports", async () => {
    const directory = await mkdtemp(resolve(import.meta.dirname, "../.test-workflow-"));
    try {
        const path = resolve(directory, "module.ts");
        await writeFile(
            path,
            [
                'import {implementation,workflowAction,workflowRun} from "@party-stack/ontology/module";',
                'import * as s from "@party-stack/ontology/schema";',
                "const parameters={ticket:s.string()};",
                'const ontology=s.ontology({id:"queue",actionTypes:{process:s.actionType({parameters, returnType:workflowRun()}),assign:s.actionType({parameters}),notify:s.actionType({parameters})}});',
                'export default implementation({ontology,actions:{assign:()=>({edits:[]}),notify:{external:"messages",version:"v2"},process:{component:workflowAction,run:({parameters,applyAction})=>{applyAction("assign",parameters)}}}});',
            ].join("\n")
        );
        const first = await Effect.runPromise(bundleModule(path));
        const graph = await Effect.runPromise(bundleDeployment(path, "update"));
        if (!("releases" in graph)) throw new Error("Expected a locked deployment.");
        expect(graph.releases[first.id]).toEqual(first);
        const actions = first.manifest.implementation.actions!;
        expect(actions.process!.kind).toBe("component");
        expect(actions.notify).toEqual({ kind: "external", external: "messages", version: "v2" });
        if (actions.assign?.kind || !actions.assign) throw new Error("Missing bundled action.");
        expect(actions.assign.export).toBe("default");
        expect(Object.values(first.artifacts)).toHaveLength(3);
        expect(first.artifacts[actions.assign.artifact]).not.toContain("process:");
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
