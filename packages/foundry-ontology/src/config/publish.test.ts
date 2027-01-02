import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import {
    provide,
    getObject,
    adapter,
    type EgressInput,
    egress,
    egressAuthority,
    implementOntology,
    schema as s,
    Type,
} from "@party-stack/ontology-spec";
import { lt } from "@party-stack/ontology-spec/expression";
import {
    build,
    buildModule,
    decodeGraph,
    encodeGraph,
    lockfile,
    module,
} from "@party-stack/ontology-storage/module";
import { Effect, Stream } from "effect";
import { Tar } from "effect/encoding";
import { expect, test } from "vite-plus/test";
import { plan, foundrySources, type FoundryDeployment } from "./plan.js";
import { prepareFoundryDeployment } from "./prepare.js";
import { publish } from "./publish.js";
import { dockerPath, functionsPath, imageName, manifestType } from "./registry.js";

const source = { origin: "https://weather.example", rid: "ri.magritte..source.test" };
const destination: FoundryDeployment = {
    repositoryRid: "ri.stemma.test",
    runtime: { functionRid: "ri.runtime", version: "1.0.0" },
};
const origin = "https://foundry.example";
const ir = s.ontology({
    id: "Forecast",
    objectTypes: {},
    functions: {
        forecast: s.functionSignature({ parameters: { city: s.string() }, returnType: s.stream(s.string()) }),
        cities: s.functionSignature({ parameters: {}, returnType: s.list(s.string()) }),
    },
});
const bound = provide(foundrySources, { https: egressAuthority(source.origin + "/v1") });
function weather(
    version?: string,
    answer = "Clear",
    api: EgressInput = getObject(bound, "Source", source.rid).access
) {
    const app = provide(
        implementOntology(ir, {
            version,
            functions: {
                forecast: {
                    imports: { api: s.egressReference() },
                    run: {
                        javascript:
                            'export async function* forecast({city},{ env, egress }){ const client=await egress.open(env.api); yield city; yield await (await client.fetch("/v1/sky")).text(); }',
                    },
                },
                cities: {
                    javascript: "export async function cities(){return [" + JSON.stringify(answer) + "]}",
                },
            },
        }),
        { api }
    );
    return app;
}
function example(version?: string, answer = "Clear") {
    return plan(decodeGraph(encodeGraph(build(weather(version, answer)))), "ri.ontology", destination);
}
const hash = (value: string | Uint8Array) => "sha256:" + createHash("sha256").update(value).digest("hex");
const api = (v: unknown) => Response.json(v);
const refused = () =>
    Response.json({ errorName: "Test:Denied", parameters: { detail: "PRIVATE DETAILS" } }, { status: 403 });
function fixture() {
    const layerType = "application/vnd.docker.image.rootfs.diff.tar.gzip";
    const layers = ["base", "old application", "dependencies", "old configuration"].map((x) => ({
        mediaType: layerType,
        digest: hash(x),
        size: x.length,
    }));
    const config = JSON.stringify({
        history: [{ created_by: "runtime" }, { created_by: "functions-typescript-gradle-plugin/1" }],
        rootfs: { type: "layers", diff_ids: layers.map((l) => l.digest) },
    });
    const manifest = {
        mediaType: manifestType,
        schemaVersion: 2,
        layers,
        config: {
            mediaType: "application/vnd.docker.container.image.v1+json",
            digest: hash(config),
            size: config.length,
        },
    };
    const runtime = { name: imageName, tagOrDigest: { type: "tag", tag: "1.0.0" }, apis: [{ version: "1" }] };
    const apiNames = new Map<string, unknown>();
    const registered = new Map<string, Record<string, unknown>[]>();
    const blobs = new Map<string, Uint8Array>();
    const manifests = new Map<string, typeof manifest>();
    const state = {
        policies: ["ri.example..policy.weather"],
        allowed: true,
        exports: true,
        domain: "weather.example",
        runtimeConfig: config,
        reject: "",
        denyName: "",
        writes: 0,
    };
    const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        const path = url.pathname;
        if (url.origin !== origin || request.redirect !== "error") throw new Error("Unexpected request");
        if (path === "/api/v2/connectivity/connections/" + source.rid)
            return api({
                rid: source.rid,
                exportSettings: {
                    exportsEnabled: state.exports,
                    exportEnabledWithoutMarkingsValidation: false,
                },
                worker: { type: "foundryWorker", networkEgressPolicyRids: state.policies },
                configuration: {
                    type: "rest",
                    domains: [{ scheme: "HTTPS", host: state.domain, port: 443 }],
                },
            });
        if (path.endsWith("/usage-restrictions/bulk"))
            return api({
                results: { [source.rid]: { enabled: state.allowed ? [{ type: "stemmaRepository" }] : [] } },
            });
        if (path === functionsPath + "/ri.runtime/specs/1.0.0")
            return api({
                spec: {
                    locator: {
                        type: "typeScriptOsdk",
                        typeScriptOsdk: {
                            artifact: {
                                type: "image",
                                image: { repositoryRid: destination.repositoryRid, image: runtime },
                            },
                        },
                    },
                },
            });
        if (
            path.startsWith(dockerPath) &&
            request.headers.get("X-Artifacts-Basic-Username") !== destination.repositoryRid
        )
            throw new Error("Expected repository");
        if (path === dockerPath + "/manifests/1.0.0") return api(manifest);
        if (path === dockerPath + "/blobs/" + manifest.config.digest)
            return new Response(state.runtimeConfig);
        if (path === functionsPath + "/batch/apiName/validate") {
            const { requests } = await request.json();
            const apiName = requests[0].apiName;
            return api({
                responses: [{ apiName, result: { type: apiName === state.denyName ? "invalid" : "valid" } }],
            });
        }
        if (path === functionsPath + "/batch/identifiers") {
            const { requests } = await request.json();
            const name = requests[0].stemmaTypeScriptOsdk.functionName;
            return api({ responses: apiNames.has(name) ? [apiNames.get(name)] : [] });
        }
        const [, rid, method, version] = path.slice(functionsPath.length).split("/");
        const history = registered.get(rid ?? "");
        if (history && method === "versions") return api({ versions: history.map((item) => item.version) });
        if (history && method === "specs" && version)
            return api({ spec: history.find((item) => item.version === version) });
        state.writes++;
        if (path === dockerPath + "/blobs/uploads/") return api({ uploadIdentifier: "abc/def" });
        if (path === dockerPath + "/blobs/uploads/abc%2Fdef") {
            const value = new Uint8Array(await request.arrayBuffer());
            if (url.searchParams.get("digest") !== hash(value)) return refused();
            blobs.set(hash(value), value);
            return new Response(null, { status: 201 });
        }
        if (path.startsWith(dockerPath + "/manifests/")) {
            const received = await request.json();
            manifests.set(path.split("/").at(-1)!, received);
            return new Response(null, { status: 201 });
        }
        if (path.endsWith("/indexOciImage")) return new Response(null, { status: 204 });
        if (path === functionsPath) {
            const { externalId } = await request.json();
            const name = externalId.stemmaTypeScriptOsdk.functionName;
            const rid = "ri.function-registry." + name;
            apiNames.set(name, { rid, apiName: name, externalId, ontologyBindings: ["ri.ontology"] });
            registered.set(rid, []);
            return api({ rid });
        }
        if (history && method === "specs") {
            const spec = await request.json();
            if (spec.apiName === state.reject) return refused();
            history.push(spec);
            return api({ spec });
        }
        throw new Error("Unexpected Foundry request");
    };
    const deploy = (publication = example()) =>
        publish(publication, origin, fetch, new AbortController().signal);
    return { state, deploy, registered, manifests, layers, blobs };
}

async function files(bytes: Uint8Array) {
    const entries = await Effect.runPromise(
        Stream.make(gunzipSync(bytes) as Uint8Array).pipe(
            Stream.pipeThroughChannel(Tar.decode()),
            Stream.mapEffect((entry) =>
                Stream.runCollect(entry.body).pipe(
                    Effect.map((body) => [entry.header.path, Buffer.concat(body).toString("utf8")] as const)
                )
            ),
            Stream.runCollect
        )
    );
    return Object.fromEntries(entries);
}

test("publish isolated images from a pinned runtime, run the assembled bridge, and replay without writes", async () => {
    const f = fixture();
    const publication = example();
    expect(await f.deploy(publication)).toEqual({ id: publication.id, changed: true });
    expect(f.manifests.size).toBe(2);
    const forecast = f.registered.get("ri.function-registry.forecast")![0]!;
    expect(forecast).toMatchObject({
        documentation: "@partyStack stream",
        version: "0.1.0",
        disableNetworkAccess: false,
        sourceConnections: [{ rid: source.rid }],
        experimental: {
            foundryAccess: [
                { type: "magritteSource", magritteSource: { locator: { magritteSourceRid: source.rid } } },
            ],
        },
        inputs: [{ name: "city", required: true, dataType: { type: "string" } }],
        output: { single: { dataType: { type: "list", list: { elementsType: { type: "string" } } } } },
        locator: {
            typeScriptOsdk: {
                sourceProvenance: { type: "stemma", stemma: { repositoryRid: destination.repositoryRid } },
            },
        },
    });
    expect(f.registered.get("ri.function-registry.cities")![0]).toMatchObject({
        disableNetworkAccess: true,
        sourceConnections: [],
    });
    const images = await Promise.all(
        Array.from(f.manifests.values(), async (manifest) => {
            expect(manifest.layers.slice(0, -1)).toEqual([f.layers[0], f.layers[2]]);
            const bytes = f.blobs.get(manifest.layers.at(-1)!.digest)!;
            const config = JSON.parse(Buffer.from(f.blobs.get(manifest.config.digest)!).toString("utf8"));
            expect(config.rootfs.diff_ids).toEqual([
                f.layers[0]!.digest,
                f.layers[2]!.digest,
                hash(gunzipSync(bytes)),
            ]);
            return files(bytes);
        })
    );
    const root = "app/var/data/typescript-functions/dist/";
    const directory = await mkdtemp(join(tmpdir(), "party-stack-fn-"));
    try {
        for (const image of images) {
            const connected = Object.hasOwn(image, root + "functions/forecast.js");
            const name = connected ? "forecast" : "cities";
            const wrapper = image[root + "functions/" + name + ".js"]!;
            expect(JSON.stringify(image).includes(source.rid)).toBe(connected);
            const folder = join(directory, name);
            await mkdir(join(folder, "functions"), { recursive: true });
            await writeFile(join(folder, "package.json"), '{"type":"module"}');
            for (const file of ["handler.js", "runtime.js"])
                await writeFile(join(folder, file), image[root + file]!);
            await writeFile(
                join(folder, "sources.js"),
                'export const getSource=({rid})=>rid; export const getHttpsConnection=()=>({url:"https://weather.example"});export const getFetch=async()=>async(url)=>new Response(url);'
            );
            const path = join(folder, "functions", name + ".js");
            await writeFile(path, wrapper.replace("@palantir/functions-sources", "../sources.js"));
            const run = (await import(/* @vite-ignore */ pathToFileURL(path).href)).default;
            const actual: string[] = [];
            for await (const value of await run("Paris")) actual.push(value);
            expect(actual).toEqual(connected ? ["Paris", "https://weather.example/v1/sky"] : ["Clear"]);
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
    const before = f.state.writes;
    expect(await f.deploy()).toEqual({ id: publication.id, changed: false });
    expect(f.state.writes).toBe(before);
    await f.deploy(example(undefined, "Cloudy"));
    expect(f.registered.get("ri.function-registry.forecast")).toHaveLength(1);
    expect(f.registered.get("ri.function-registry.cities")!.map((s) => s.version)).toEqual([
        "0.1.0",
        "0.1.1",
    ]);
});

test("preflight every function, enforce source restrictions, and reject drift before publication", async () => {
    const f = fixture();
    f.state.domain = "other.example";
    await expect(f.deploy()).rejects.toThrow("one configured HTTPS origin");
    f.state.domain = "weather.example";
    f.state.policies = [];
    f.state.exports = false;
    f.state.allowed = false;
    await expect(f.deploy()).rejects.toThrow("an attached network egress policy, exports, code imports");
    f.state.exports = true;
    f.state.policies.push("ri.example..policy.weather");
    f.state.allowed = false;
    await expect(f.deploy()).rejects.toThrow("code imports");
    f.state.allowed = true;
    f.state.denyName = "cities";
    await expect(f.deploy()).rejects.toThrow("validate the API name");
    f.state.denyName = "";
    f.state.runtimeConfig += " ";
    await expect(f.deploy()).rejects.toThrow("digest mismatch");
    expect(f.state.writes).toBe(0);
});

test("resume a partially registered version and protect immutable versions", async () => {
    const f = fixture();
    const app = example("1.0.0");
    f.state.reject = "cities";
    await expect(f.deploy(app)).rejects.toThrow("Foundry could not register cities (HTTP 403, Test:Denied).");
    f.state.reject = "";
    expect((await f.deploy(app)).changed).toBe(true);
    expect(f.registered.get("ri.function-registry.forecast")).toHaveLength(1);
    expect(f.registered.get("ri.function-registry.cities")).toHaveLength(1);
    const writes = f.state.writes;
    await expect(f.deploy(example("1.0.0", "Cloudy"))).rejects.toThrow("immutable");
    await expect(f.deploy(example("0.9.0"))).rejects.toThrow("immutable");
    expect(f.state.writes).toBe(writes);
});

test("a module input selects a live source property without baking any approval state into the release", async () => {
    const packageWithChoice = module({
        imports: { source: s.objectReference("Source", "string") },
        build({ source }) {
            const api = getObject(bound, "Source", source).access;
            return { forecast: weather(undefined, "Clear", api) };
        },
    });
    expect(packageWithChoice.signature.imports[0]?.type.kind).toBe("objectReference");
    const { forecast } = provide(packageWithChoice, { source: source.rid });
    const graph = decodeGraph(encodeGraph(build(forecast)));
    const publication = plan(graph, "ri.ontology", destination);
    expect(publication.sources).toEqual([source]);
    const f = fixture();
    f.state.policies = [];
    await expect(f.deploy(publication)).rejects.toThrow("attached network egress policy");
    expect(f.state.writes).toBe(0);
    f.state.policies = ["ri.example..policy.weather"];
    expect((await f.deploy(publication)).changed).toBe(true);
    const writes = f.state.writes;
    f.state.policies = [];
    await expect(f.deploy(publication)).rejects.toThrow("attached network egress policy");
    expect(f.state.writes).toBe(writes);
});

test("only the terminal Foundry Source.access provider can be lowered", () => {
    const other = provide(adapter(foundrySources.ontology, "other"), {
        https: egressAuthority(source.origin),
    });
    const socket = provide(foundrySources, { https: egressAuthority(source.origin, { webSocket: true }) });
    for (const api of [
        egress(source.origin),
        getObject(other, "Source", source.rid).access,
        getObject(socket, "Source", source.rid).access,
    ]) {
        expect(() => plan(build(weather(undefined, undefined, api)), "ri.ontology", destination)).toThrow(
            /Foundry Source.access/
        );
    }
    const pub = example();
    expect(pub.sources).toEqual([source]);
    expect(pub.functions.find((fn) => fn.name === "forecast")!.grants).toEqual({
        api: { ...source, methods: ["GET"], pathPrefix: "/v1" },
    });
    expect(pub.functions.find((fn) => fn.name === "cities")!.grants).toEqual({});
    const lock = lockfile(build(weather()));
    const rebound = weather(
        undefined,
        undefined,
        getObject(bound, "Source", "ri.magritte..source.other").access
    );
    expect(() => build(rebound, { lock })).toThrow(/lockfile/);
    expect(plan(build(rebound), "ri.ontology", destination).sources[0]?.rid).toBe(
        "ri.magritte..source.other"
    );
});
test("plain releases require code, fixed destinations and portable function value types", () => {
    const base = { id: "Probe", objectTypes: [], types: [], actionTypes: [], linkTypes: [] };
    const fn = { name: "read", displayName: "Read", parameters: [], returnType: Type.string() };
    const ontology = { ...base, functions: [fn] };
    const functions = { read: { javascript: "export function read(){return 'ok'}" } };
    const release = buildModule({
        ontology,
        functions: { ...functions, read: { ...functions.read, imports: { api: s.egressReference().ir } } },
    });
    expect(() => plan(release, "ri.ontology", destination)).toThrow("Foundry Source.access");
    expect(() =>
        plan(
            buildModule({ ontology, functions: { read: { external: "read", version: "1" } } }),
            "ri.ontology",
            destination
        )
    ).toThrow("bundled JavaScript");
    expect(() =>
        plan(
            buildModule({
                ontology: { ...ontology, functions: [{ ...fn, returnType: Type.timestamp() }] },
                functions,
            }),
            "ri.ontology",
            destination
        )
    ).toThrow("Unsupported Foundry");
    expect(() =>
        plan(buildModule({ ontology: { ...base, functions: [] } }), "ri.ontology", destination)
    ).toThrow("stateless function");
});

test("a function publication cannot silently discard an action with an input-only check", async () => {
    const release = buildModule({
        ontology: s.ontology({
            id: "Bookings",
            functions: { available: s.functionSignature({ parameters: {}, returnType: s.boolean() }) },
            actionTypes: {
                book: s.actionType({
                    parameters: { start: s.integer(), end: s.integer() },
                    checks: [{ test: ({ start, end }) => lt(start, end), message: "Choose a later end." }],
                }),
            },
        }),
        functions: { available: { javascript: "export const available = () => true" } },
        actionTypes: { book: { javascript: "export const book = () => ({ edits: [] })" } },
    });
    const { plan, publication } = await Effect.runPromise(
        prepareFoundryDeployment(release, "ri.ontology", destination)
    );
    expect(plan.functions).toEqual(["available"]);
    expect(plan.blockers).toContain("Only stateless function modules can be directly deployed to Foundry.");
    expect(publication).toBeUndefined();
});

test("the Foundry plan rejects a library it cannot deploy before constructing an upload", () => {
    const release = buildModule({
        ontology: s.ontology({
            id: "Calculator",
            functions: { sum: s.functionSignature({ parameters: {}, returnType: s.integer() }) },
        }),
        functions: {
            sum: { javascript: { source: "export const sum = () => 42;", wasm: ["AGFzbQEAAAA="] } },
        },
    });
    expect(() => plan(release, "ri.ontology", destination)).toThrow(/embedded WebAssembly for sum/);
});
