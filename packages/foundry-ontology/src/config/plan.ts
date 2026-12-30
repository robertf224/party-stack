import { egress, type FunctionDef, type ModuleRelease, type TypeDef } from "@party-stack/ontology-spec";
import { verifyGraph, verifyRelease, type ReleaseGraph } from "@party-stack/ontology-storage/module";
import { functionDocumentation } from "../streamDeclaration.js";
import type { Grant } from "./runtime.js";

export interface FoundrySource {
    readonly rid: string;
    /** Exactly one approved HTTPS origin. The source holds the credentials. */
    readonly origin: string;
}

export interface FoundryDeployment {
    readonly repositoryRid: string;
    /** Pin an ordinary TypeScript v2 build from this repository for its
     * platform runtime and installed dependencies. Never reuse its source. */
    readonly runtime: { readonly functionRid: string; readonly version: string };
    /** Bind each release import to a Foundry Data Connection. Several sources
     * may use the same origin with different credentials. A fixed binding
     * in an assembled graph must agree with the source's HTTPS origin. */
    readonly sources?: Readonly<Record<string, FoundrySource>>;
}

export const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export function identifier(rid: string) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rid))
        throw new TypeError("Invalid Foundry resource identifier.");
    return rid;
}

function dataType(type: TypeDef): Record<string, unknown> {
    switch (type.kind) {
        case "list":
            return { type: "list", list: { elementsType: dataType(type.value.elementType) } };
        case "string":
            if (type.value.constraint || type.value.suggestions?.length)
                throw new TypeError(
                    "Foundry function publication cannot preserve string constraints or suggestions."
                );
            return { type: "string", string: {} };
        case "boolean":
        case "integer":
        case "double":
            return { type: type.kind, [type.kind]: {} };
        default:
            throw new TypeError("Unsupported Foundry function value type " + type.kind + ".");
    }
}

function signature(fn: FunctionDef) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(fn.name)) throw new TypeError("Expected a Foundry function name.");
    const inputs = fn.parameters.map((p) => ({
        name: p.name,
        description: p.description,
        dataType: dataType(p.type),
        required: true,
        constraints: [],
    }));
    const streamed = fn.returnType.kind === "stream";
    const result =
        fn.returnType.kind === "stream"
            ? { type: "list", list: { elementsType: dataType(fn.returnType.value.elementType) } }
            : dataType(fn.returnType);
    return {
        name: fn.name,
        displayName: fn.displayName,
        id: fn.id,
        streamed,
        documentation: functionDocumentation(fn.description, streamed),
        inputs,
        output: { type: "single", single: { dataType: result } },
    };
}

/** Compile every handler before acquiring credentials or creating any resources.
 * A direct function deployment must never silently drop policy or state. */
export function plan(input: ModuleRelease | ReleaseGraph, ontologyRid: string, target: FoundryDeployment) {
    const graph = "nodes" in input ? verifyGraph(input) : undefined;
    const root = graph?.nodes[graph.root];
    if (
        graph &&
        (!root ||
            root.implementation.kind !== "owned" ||
            root.exports ||
            Object.keys(graph.nodes).length !== 1 ||
            root.implementation.storage ||
            root.implementation.history ||
            Object.keys(root.imports).length)
    )
        throw new TypeError(
            "Foundry function deployment needs one module without storage options or ontology imports."
        );
    const release =
        graph && root?.implementation.kind === "owned"
            ? graph.releases[root.implementation.release]!
            : verifyRelease(input);
    const { ontology, implementation, version, imports, indexes, migrations } = release.manifest;
    if (
        Object.keys(imports ?? {}).length ||
        Object.keys(release.manifest.objects ?? {}).length ||
        indexes?.length ||
        migrations?.length ||
        ontology.policy ||
        ontology.user ||
        ontology.context ||
        ontology.types.length ||
        ontology.objectTypes.length ||
        ontology.linkTypes.length ||
        ontology.actionTypes.length ||
        !ontology.functions.length
    )
        throw new TypeError("Only stateless function modules can be directly deployed to Foundry.");
    if (
        !stableVersion.test(target.runtime.version) ||
        (version !== undefined && !stableVersion.test(version))
    )
        throw new TypeError("Foundry publication requires stable major.minor.patch versions.");
    const repositoryRid = identifier(target.repositoryRid);
    const runtime = { functionRid: identifier(target.runtime.functionRid), version: target.runtime.version };
    const sources = new Map<string, FoundrySource>();
    const functions = ontology.functions.map((fn) => {
        const source = implementation.functions[fn.name]!;
        if ("external" in source)
            throw new TypeError("Foundry deployment requires bundled JavaScript for " + fn.name + ".");
        const grants: Record<string, Grant> = Object.fromEntries(
            (source.egress ?? []).map((slot) => {
                const binding =
                    target.sources && Object.hasOwn(target.sources, slot) ? target.sources[slot] : undefined;
                if (!binding) throw new TypeError("Missing Foundry source for import " + slot + ".");
                const edge = root ? root.egress?.[slot] : egress(binding.origin);
                if (
                    !edge ||
                    edge.webSocket ||
                    ("reference" in edge && edge.reference) ||
                    edge.handler ||
                    edge.requestHeaders?.length ||
                    edge.origin !== binding.origin
                )
                    throw new TypeError(
                        "Expected a fixed HTTPS binding matching the Foundry source for " + slot + "."
                    );
                const { origin, rid } = binding;
                const url = new URL(origin);
                if (url.protocol !== "https:" || url.origin !== origin)
                    throw new TypeError("Expected a canonical HTTPS origin.");
                if (sources.has(rid) && sources.get(rid)!.origin !== origin)
                    throw new TypeError("A Foundry source must map to one origin.");
                sources.set(identifier(rid), { rid, origin });
                return [slot, { ...edge, rid, origin }];
            })
        );
        const code = release.artifacts[source.artifact];
        if (typeof code !== "string")
            throw new TypeError("The Foundry target cannot deploy embedded WebAssembly for " + fn.name + ".");
        const filePath = "typescript-functions/src/functions/" + fn.name + ".ts";
        return {
            ...signature(fn),
            grants,
            entry: source.export,
            code,
            externalId: {
                type: "stemmaTypeScriptOsdk",
                stemmaTypeScriptOsdk: { repositoryRid, filePath, functionName: fn.name },
            },
        };
    });
    return {
        id: graph?.id ?? release.id,
        ontologyRid: identifier(ontologyRid),
        repositoryRid,
        runtime,
        version,
        functions,
        sources: Array.from(sources.values()),
    };
}

export type Publication = ReturnType<typeof plan>;
export type PublishedFunction = Publication["functions"][number];
