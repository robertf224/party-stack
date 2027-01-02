import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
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
    implementOntology,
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
            functions: {
                get: {
                    javascript: "export const get = () => 'ok'",
                    imports: { api: s.egressReference().ir },
                },
            },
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
    const example = implementOntology(tasks, {
        functions: { label: ({ priority }) => priority.toFixed() },
    });
    expect(example.functions.label({ priority: 7 })).toBe("7");
    // @ts-expect-error labels return strings
    implementOntology(tasks, { functions: { label: ({ priority }) => priority } });
    // @ts-expect-error no such parameter
    implementOntology(tasks, { functions: { label: ({ missing }) => String(missing) } });
});

test("the source build bundles just the code each handler reaches and rejects dynamic captures", async () => {
    const directory = await mkdtemp(resolve(import.meta.dirname, "../.test-bundle-"));
    try {
        const path = resolve(directory, "module.ts");
        const write = (handler: string, kind = "const") =>
            writeFile(
                path,
                [
                    'import {implementOntology} from "@party-stack/ontology/module";',
                    'import * as s from "@party-stack/ontology/schema";',
                    'import { prefix } from "./prefix.js";',
                    'import other from "./other.js";',
                    'const ignored = "unrelated-data";',
                    'const { privateValue } = { privateValue: "dynamic" };',
                    kind + ' suffix = "!";',
                    "function format(n: number) {return prefix + n + suffix}",
                    "const signature = s.functionSignature({parameters:{priority:s.integer()},returnType:s.string()});",
                    'const ontology=s.ontology({id:"labels",context:{type:s.struct({tenant:s.string()})},functions:{label:signature,other:signature}});',
                    "export default implementOntology(ontology,{ functions:{label:" + handler + ", other}});",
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
        expect(JSON.stringify(first.artifacts)).not.toContain("unrelated-data");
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
            buildGraph(implementOntology({ release, exports: surface }));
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

test("a static module export carries its inline implementation but no assembly values", async () => {
    const directory = await mkdtemp(resolve(import.meta.dirname, "../.test-source-"));
    try {
        const entry = resolve(directory, "entry.ts");
        const body = [
            "return {reader:provide(implementOntology(contract,{functions:{status:{imports:{service:s.egressReference()},run:async (_,{ egress, env })=>{",
            'const api=await egress.open(env.service);return (await api.fetch("/api/status")).text()',
            "}}}}),{service})};",
        ].join("\n");
        const fixture = (declaration: string) =>
            [
                'import {implementOntology,module,moduleSignature,provide,egress} from "@party-stack/ontology/module";',
                'import * as s from "@party-stack/ontology/schema";',
                'const contract=s.ontology({id:"reader",functions:{status:s.functionSignature({parameters:{},returnType:s.string()})}});',
                "const imports={upstream:s.egressReference(),service:s.egressReference(),label:s.string()};",
                declaration,
                'const upstream=egress("https://status.example/api",{handler:{run:async r=>{await r.forward({path:"/api/selected"})}}});',
                'const service=egress("https://other.example/api",{handler:{run:async r=>{await r.forward({path:"/api/unused"})}}});',
                'export default provide(reader,{upstream,service,label:"assembly-only"}).reader;',
            ].join("\n");
        const implementation = `{imports,build({upstream:service,label}){${body}}}`;
        const source = fixture(`const reader=module(${implementation});`);
        await writeFile(entry, source);
        const graph = await Effect.runPromise(bundleDeployment(entry));
        if (!("nodes" in graph)) throw new Error("Expected a deployment.");
        expect(JSON.stringify(graph)).not.toContain("assembly-only");
        expect(JSON.stringify(graph)).toContain("/api/status");
        // Trace the supplied binding, even if a different input happens to
        // have the same name as the local function's import.
        expect(JSON.stringify(graph)).toContain("/api/selected");
        expect(JSON.stringify(graph)).not.toContain("/api/unused");
        for (const declaration of [
            `const signature=moduleSignature({exports:{reader:contract}});const reader=module(signature,${implementation});`,
            `const signature=moduleSignature({imports,exports:{reader:contract}});const reader=module(signature,({upstream:service,label})=>{${body}});`,
        ]) {
            await writeFile(entry, fixture(declaration));
            expect((await Effect.runPromise(bundleDeployment(entry))).id).toEqual(graph.id);
        }
        await writeFile(
            entry,
            source
                .replace("export default provide(", "const {reader: chosen}=provide(")
                .replace(").reader;", "); export default chosen;")
        );
        expect((await Effect.runPromise(bundleDeployment(entry))).id).toEqual(graph.id);
        await writeFile(
            entry,
            source.replace('return (await api.fetch("/api/status")).text()', "return label")
        );
        await expect(Effect.runPromise(bundleDeployment(entry))).rejects.toThrow(/cannot capture/);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 20_000);

test("a field path bundles the providing implementation and preserves a live value dependency", async () => {
    const directory = await mkdtemp(resolve(import.meta.dirname, "../.test-field-"));
    try {
        const entry = resolve(directory, "entry.ts");
        const code = [
            'import {implementOntology,module,provide,getObject} from "@party-stack/ontology/module";',
            'import * as s from "@party-stack/ontology/schema";',
            "const name=s.functionSignature({parameters:{},returnType:s.string()});",
            'const directory=s.ontology({id:"directory",functions:{title:name},objectTypes:{Setting:s.objectType({primaryKey:"id",properties:{id:s.string(),options:s.struct({timezone:s.string()})}})}});',
            'const reports=s.ontology({id:"reports",functions:{region:name}});',
            'const owner=implementOntology(directory,{functions:{title:()=>"provider-code"}});',
            "const app=module({imports:{label:s.string()},build({label}){",
            'const account=getObject(owner,"Setting","office");',
            "return {reports:provide(implementOntology(reports,{functions:{region:{imports:{zone:s.string(),label:s.string()},run:(_,ctx)=>ctx.env.label+ctx.env.zone}}}),{zone:account.options.timezone,label})};",
            "}});",
            'export default provide(app,{label:"zone-label"}).reports;',
        ].join("\n");
        await writeFile(entry, code);
        const graph = await Effect.runPromise(bundleDeployment(entry));
        if (!("nodes" in graph)) throw new Error("Expected a deployment");
        expect(Object.keys(graph.releases)).toHaveLength(2);
        expect(JSON.stringify(graph.artifacts ?? graph.releases)).toContain("provider-code");
        expect(graph.nodes[graph.root]?.constants?.values).toEqual({ label: "zone-label" });
        expect(JSON.stringify(graph.releases)).not.toContain("zone-label");
        expect(graph.nodes[graph.root]?.imports.zone?.source).toMatchObject({
            path: ["options", "timezone"],
            primaryKey: "office",
            type: { kind: "string" },
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 20_000);

test("a packaged app resolves each nested module's inline functions from their own static scope", async () => {
    const directory = await mkdtemp(resolve(import.meta.dirname, "../.test-package-"));
    try {
        const header = [
            'import {implementOntology,provide,egress} from "@party-stack/ontology/module";',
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
                "export default implementOntology(catalog,{functions:{label:(_,{ effect })=>Effect.map(effect.query(books),rows=>prefix+rows.length)}});",
            ].join("\n")
        );
        const entry = resolve(directory, "index.ts");
        await writeFile(
            entry,
            [
                ...header,
                'import catalog from "./catalog.js";',
                'const prefix="public-";',
                'const marker="outbound-only";',
                'const status=egress("https://health.example",{pathPrefix:"/status",requestHeaders:["x-label"],handler:{run: async(request,ctx)=>{if(request.kind==="fetch") await request.forward({headers:{"x-label":marker+ctx.user}})}}});',
                'const books=queryBuilder<typeof catalog.ontology.Type>().from({b:"Book"});',
                'const ontology=s.ontology({id:"reader",user:s.string(),functions:{label:s.functionSignature({parameters:{},returnType:s.string()})}});',
                'const app=implementOntology(ontology,{imports:{library:catalog.ontology},functions:{label:{imports:{api:s.egressReference()},run:async (_,{ env, user, open, egress })=>{const lib=await open(env.library);const api=await egress.open(env.api);return prefix+user+(await lib.query(books)).length+await (await api.fetch("/status")).text()}}}});',
                "export default provide(app,()=>{const local=catalog;return {library:local,api:status}});",
            ].join("\n")
        );
        const graph = await Effect.runPromise(bundleDeployment(entry));
        if (!("nodes" in graph)) throw new Error("Expected graph");
        const releases = Object.values(graph.releases);
        expect(releases).toHaveLength(2);
        const child = releases.find((r) => r.manifest.ontology.id === "catalog")!;
        const parent = releases.find((r) => r.manifest.ontology.id === "reader")!;
        expect(JSON.stringify(child.artifacts)).not.toContain("public-");
        expect(JSON.stringify(parent.artifacts)).not.toContain("library-");
        expect(JSON.stringify(parent.artifacts)).not.toContain("outbound-only");
        expect(JSON.stringify(graph.artifacts)).toContain("outbound-only");
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const host = yield* makeHost({
                        loadJavaScript: loadTrustedJavaScript,
                    }).pipe(
                        Effect.updateService(Platform, (p) => ({
                            ...p,
                            egress: {
                                version: "1",
                                allow: ["https://health.example"],
                                fetch: (request: Request) =>
                                    Effect.succeed(
                                        new Response(
                                            request.url === "https://health.example/status" &&
                                                request.headers.get("x-label") === "outbound-onlyme"
                                                ? "-healthy"
                                                : "-wrong"
                                        )
                                    ),
                            },
                        }))
                    );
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
        // The runtime would select the final property. Never sign a package
        // with the first handler the source walker happens to encounter.
        const source = await readFile(entry, "utf8");
        const ambiguous = source.replace(
            "library:local,api:status",
            "library:local,api:status,...{api:status}"
        );
        expect(ambiguous).not.toBe(source);
        await writeFile(entry, ambiguous);
        await expect(Effect.runPromise(bundleDeployment(entry))).rejects.toThrow(/static properties/);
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
                'import {implementOntology,workflow,workflowRun} from "@party-stack/ontology/module";',
                'import * as s from "@party-stack/ontology/schema";',
                "const parameters={ticket:s.string()};",
                'const ontology=s.ontology({id:"queue",actionTypes:{process:s.actionType({parameters, returnType:workflowRun()}),assign:s.actionType({parameters}),notify:s.actionType({parameters})}});',
                'export default implementOntology(ontology,{actionTypes:{assign:()=>({edits:[]}),notify:{external:"messages",version:"v2"},process:workflow(({parameters,applyAction})=>{applyAction("assign",parameters)})}});',
            ].join("\n")
        );
        const first = await Effect.runPromise(bundleModule(path));
        const graph = await Effect.runPromise(bundleDeployment(path, "update"));
        if (!("releases" in graph)) throw new Error("Expected a locked deployment.");
        expect(graph.releases[first.id]).toEqual(first);
        const actions = first.manifest.implementation.actionTypes!;
        expect(actions.process!.kind).toBe("private");
        expect(actions.notify).toEqual({ kind: "external", external: "messages", version: "v2" });
        if (actions.assign?.kind !== "javascript" || actions.assign.mode !== "edits")
            throw new Error("Missing bundled action.");
        expect(actions.assign.export).toBe("default");
        expect(Object.values(first.artifacts)).toHaveLength(3);
        expect(first.artifacts[actions.assign.artifact]).not.toContain("process:");
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("bundleDeployment isolates action phases, replays receipts and leaves no write on rejection", async () => {
    const directory = await mkdtemp(resolve(import.meta.dirname, "../.test-actions-"));
    try {
        const path = resolve(directory, "actions.ts");
        await writeFile(
            path,
            [
                'import {implementOntology,provide,egress,ActionImplementationError} from "@party-stack/ontology/module";',
                'import * as s from "@party-stack/ontology/schema";',
                "const args = {parameters:{ticket:s.string()},returnType:s.string()};",
                'const app = s.ontology({id:"support",objectTypes:{Ticket:s.objectType({primaryKey:"id",properties:{id:s.string()}})},actionTypes:{save:s.actionType(args),send:s.actionType(args)}});',
                'const receiver=egress("https://alerts.example",{methods:["POST"]});',
                'const prefix="/cleanup/";',
                'const after = async(data,{env,egress})=>{await (await egress.open(env.sink)).fetch(prefix+data,{method:"POST"})};',
                "export default provide(implementOntology(app,{actionTypes:{",
                'save:{mode:"atomic",imports:{sink:s.egressReference()},run:async({ticket},ctx)=>{',
                'if(Object.keys(ctx.env).length)throw Error("unexpected grant during a transaction");',
                'await ctx.transaction(tx=>tx.put("Ticket",{id:ticket}));ctx.afterCommit(ticket);',
                'if(ticket==="blocked")throw new ActionImplementationError("InvalidRequest");return ticket;},afterCommit:after},',
                'send:{mode:"effect",imports:{api:s.egressReference()},run: async({ticket},ctx)=>{',
                'if(ctx.env.sink)throw Error("another handler granted egress");',
                'const saved=await ctx.transaction(tx=>tx.get("Ticket",ticket));',
                'if(!saved)return "no ticket";',
                'return (await (await ctx.egress.open(ctx.env.api)).fetch("/alert/"+saved.id,{method:"POST"})).text()}}}}),{api:receiver,sink:receiver});',
            ].join("\n")
        );
        const graph = await Effect.runPromise(bundleDeployment(path));
        if (!("releases" in graph)) throw new Error("Expected an assembled application");
        const { manifest, artifacts } = Object.values(graph.releases)[0]!;
        const { save, send } = manifest.implementation.actionTypes!;
        expect(save).toMatchObject({
            kind: "javascript",
            mode: "atomic",
            afterCommit: "afterCommit",
            imports: { sink: s.egressReference().ir },
        });
        expect(send).toMatchObject({
            kind: "javascript",
            mode: "effect",
            imports: { api: s.egressReference().ir },
        });
        if (send?.kind !== "javascript" || save?.kind !== "javascript")
            throw new Error("Missing action declarations.");
        expect(artifacts[send.artifact]).not.toContain("/cleanup/");
        expect(artifacts[save.artifact]).not.toContain("/alert/");
        const calls: string[] = [];
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const host = yield* makeHost({ loadJavaScript: loadTrustedJavaScript });
                    yield* host.deploy("support", graph);
                    const { backend } = yield* (yield* host.bind("support", manifest.ontology)).get({});
                    const apply = (name: string, ticket: string) =>
                        backend.applyAction({ name, id: name + "/" + ticket, parameters: { ticket } });
                    expect((yield* Effect.flip(apply("save", "blocked"))).kind).toBe("InvalidRequest");
                    expect((yield* apply("send", "blocked")).result).toBe("no ticket");
                    expect(calls).toEqual([]);
                    const result = yield* apply("save", "one");
                    expect(result.result).toBe("one");
                    expect(yield* apply("save", "one")).toEqual(result);
                    expect(calls).toEqual(["/cleanup/one"]);
                    expect((yield* apply("send", "one")).result).toBe("delivered");
                    expect(calls).toEqual(["/cleanup/one", "/alert/one"]);
                })
            ).pipe(
                Effect.provide(
                    Platform.layer(MemoryRuntime.layer, {
                        egress: {
                            version: "one",
                            allow: ["https://alerts.example"],
                            fetch: (request) =>
                                Effect.sync(() => {
                                    calls.push(new URL(request.url).pathname);
                                    return new Response("delivered");
                                }),
                        },
                    })
                )
            )
        );
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("one Wasm library follows ordinary handler captures, releases, receipts and upgrades", async () => {
    const directory = await mkdtemp(resolve(import.meta.dirname, "../.test-wasm-"));
    try {
        const path = resolve(directory, "module.ts");
        // (module (func (export "add") (param i32 i32) (result i32)
        //   local.get 0 local.get 1 i32.add))
        const bytes = Buffer.from(
            "0061736d0100000001070160027f7f017f030201000707010361646400000a09010700200020016a0b",
            "hex"
        );
        const library = resolve(directory, "sum.wasm");
        await writeFile(library, bytes);
        await writeFile(
            path,
            [
                'import {implementOntology} from "@party-stack/ontology/module";',
                'import * as s from "@party-stack/ontology/schema";',
                'import * as math from "./sum.wasm";',
                "const args={ parameters: {n:s.integer()}, returnType:s.integer() };",
                'const ontology=s.ontology({id:"counter", functions:{step:s.functionSignature(args), echo:s.functionSignature(args)}, actionTypes:{advance:s.actionType(args)}});',
                "export default implementOntology(ontology,{functions:{step:({n})=>math.add(n,2),echo:({n})=>n},actionTypes:{advance:({n})=>({edits:[],result:math.add(n,3)})}});",
            ].join("\n")
        );
        const compile = () => Effect.runPromise(bundleModule(path));
        const release = await compile();
        const { step, echo } = release.manifest.implementation.functions;
        if (!step?.artifact || !echo?.artifact) throw new Error("Missing exports");
        expect(typeof release.artifacts[echo.artifact]).toBe("string");
        const artifact = release.artifacts[step.artifact]!;
        if (typeof artifact === "string") throw new Error("Expected embedded library");
        expect(artifact.wasm).toEqual([bytes.toString("base64")]);
        expect(artifact.source).not.toContain(directory);
        expect((await compile()).id).toBe(release.id);
        // Change only the binary (i32.add -> i32.sub).
        bytes[bytes.length - 2] = 0x6b;
        await writeFile(library, bytes);
        const next = await compile();
        expect(next.id).not.toBe(release.id);
        expect(next.manifest.revision).toBe(release.manifest.revision);
        expect(next.manifest.implementation.functions.echo).toEqual(echo);
        expect(next.manifest.implementation.functions.step?.version).not.toBe(step.version);
        await rm(library);
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const host = yield* makeHost({ loadJavaScript: loadTrustedJavaScript });
                    for (const [index, bundle] of [release, next].entries()) {
                        yield* host.deploy("counter", buildGraph(implementOntology({ release: bundle })));
                        const { backend } = yield* (yield* host.bind(
                            "counter",
                            bundle.manifest.ontology
                        )).get({});
                        expect(yield* backend.executeFunction("step", { n: 40 })).toBe(index ? 38 : 42);
                        const edit = { name: "advance", parameters: { n: 5 }, id: "advance-" + index };
                        const receipt = yield* backend.applyAction(edit);
                        expect(receipt.result).toBe(index ? 2 : 8);
                        expect(yield* backend.applyAction(edit)).toEqual(receipt);
                    }
                })
            ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        );
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 30000);
