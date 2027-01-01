import {
    adapter,
    schema as s,
    type FunctionDef,
    type ModuleRelease,
    type TypeDef,
} from "@party-stack/ontology-spec";
import {
    contractId,
    verifyGraph,
    verifyRelease,
    type ReleaseGraph,
    type ReleaseNode,
} from "@party-stack/ontology-storage/module";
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
}

/** A target-supplied directory. A source is addressed by RID, not origin:
 * two credentials can legitimately serve the same host. The selected field
 * lowers to the native Functions source import, never a second proxy. */
const directory = s.ontology({
    id: "party-stack.foundry.connectivity",
    objectTypes: {
        Source: s.objectType({
            primaryKey: "rid",
            properties: { rid: s.string(), access: s.egressReference("https") },
        }),
    },
});
export const foundrySources = adapter(directory, "foundry.connectivity");

function sourceGrant(graph: ReleaseGraph | undefined, root: ReleaseNode | undefined, slot: string): Grant {
    const edge = root?.imports[slot];
    const source = edge?.source;
    const node = edge && graph?.nodes[edge.target];
    const impl = node?.implementation;
    const https = node?.egress?.https;
    if (
        !node ||
        !source ||
        source.objectType !== "Source" ||
        source.path.length !== 1 ||
        source.path[0] !== "access" ||
        typeof source.primaryKey !== "string" ||
        impl?.kind !== "adapter" ||
        !("name" in impl) ||
        impl.name !== foundrySources.adapter ||
        impl.dynamic ||
        edge.contract !== contractId(directory) ||
        node.parameters ||
        node.exports ||
        Object.keys(node.imports).length ||
        node.locals ||
        node.router ||
        !https ||
        Object.keys(node.egress!).length !== 1 ||
        !https.reference ||
        https.webSocket ||
        https.handler ||
        https.requestHeaders?.length
    )
        throw new TypeError(
            "Provide " + slot + " from a Foundry Source.access property with a fixed HTTPS boundary."
        );
    return {
        rid: identifier(source.primaryKey),
        origin: https.origin,
        methods: https.methods,
        pathPrefix: https.pathPrefix,
    };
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
            root.implementation.storage ||
            root.implementation.history ||
            graph.outputs ||
            root.parameters ||
            root.router ||
            root.locals ||
            Object.values(root.imports).some((edge) => !edge.source) ||
            Object.keys(graph.nodes).length !==
                1 + new Set(Object.values(root.imports).map((edge) => edge.target)).size)
    )
        throw new TypeError(
            "Foundry function deployment accepts a stateless module and fixed source dependencies only."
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
            (source.imports ?? []).map((slot) => {
                const grant = sourceGrant(graph, root, slot);
                const { origin, rid } = grant;
                if (sources.has(rid) && sources.get(rid)!.origin !== origin)
                    throw new TypeError("A Foundry source must map to one origin.");
                sources.set(rid, { rid, origin });
                return [slot, grant];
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
