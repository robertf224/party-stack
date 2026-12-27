import { z } from "zod";
import { assemble, loadRuntime, sourceIds, upload, type Image } from "./image.js";
import { identifier, stableVersion, type Publication, type PublishedFunction } from "./plan.js";
import { functionsPath, registry, type Registry } from "./registry.js";

const connection = z.object({
    rid: z.string(),
    exportSettings: z.object({ exportsEnabled: z.boolean() }),
    worker: z.object({ type: z.literal("foundryWorker"), networkEgressPolicyRids: z.array(z.string()) }),
    configuration: z.object({
        type: z.literal("rest"),
        domains: z.array(z.object({ scheme: z.string(), host: z.string(), port: z.number() })),
    }),
});
const restrictions = z.object({
    results: z.record(z.string(), z.object({ enabled: z.array(z.object({ type: z.string() })) })),
});

/** Never toggle imports, approve policies or enable exports while deploying. */
async function checkSources(client: Registry, { sources }: Publication) {
    if (!sources.length) return;
    const pending = new Map<string, string[]>();
    for (const { rid, origin } of sources) {
        const info = await client.json(
            "read an HTTPS source",
            "/api/v2/connectivity/connections/" + rid,
            connection
        );
        const [domain] = info.configuration.domains;
        const url = new URL(origin);
        if (
            info.rid !== rid ||
            !domain ||
            info.configuration.domains.length !== 1 ||
            domain.scheme !== "HTTPS" ||
            domain.host !== url.hostname ||
            domain.port !== Number(url.port || 443)
        )
            throw new Error("The Foundry REST source must match exactly one configured HTTPS origin.");
        const required: string[] = [];
        if (!info.worker.networkEgressPolicyRids.length) required.push("an approved network egress policy");
        if (!info.exportSettings.exportsEnabled) required.push("exports");
        pending.set(rid, required);
    }
    // Foundry accepts at most 100 RIDs in one read.
    for (let i = 0; i < sources.length; i += 100) {
        const group = sources.slice(i, i + 100).map((s) => s.rid);
        const permissions = await client.json(
            "verify source import permissions",
            "/magritte-coordinator/api/code-resource-source-import/sources/usage-restrictions/bulk",
            restrictions,
            { sourceRids: group },
            { method: "PUT" }
        );
        for (const rid of group) {
            if (!permissions.results[rid]?.enabled.some((x) => x.type === "stemmaRepository"))
                pending.get(rid)!.push("code imports");
        }
    }
    const problems = Array.from(pending, ([rid, missing]) =>
        missing.length ? "The Foundry source " + rid + " needs " + missing.join(", ") + "." : ""
    ).filter(Boolean);
    if (problems.length) throw new Error(problems.join(" "));
}
const candidates = z.object({
    responses: z
        .array(
            z.object({
                rid: z.string(),
                ontologyBindings: z.array(z.string()),
                apiName: z.string().nullish(),
                externalId: z.object({
                    type: z.literal("stemmaTypeScriptOsdk"),
                    stemmaTypeScriptOsdk: z.object({
                        repositoryRid: z.string(),
                        filePath: z.string(),
                        functionName: z.string(),
                    }),
                }),
            })
        )
        .max(1),
});
const versions = z.object({
    versions: z.array(z.string().regex(stableVersion)),
    pageToken: z.string().nullish(),
});
const validation = z.object({
    responses: z
        .array(z.object({ apiName: z.string(), result: z.object({ type: z.literal("valid") }) }))
        .length(1),
});
const published = z.object({
    spec: z.object({
        version: z.string(),
        documentation: z.string().nullish(),
        sourceConnections: z.array(z.object({ rid: z.string() })),
        disableNetworkAccess: z.boolean(),
        locator: z.object({
            type: z.literal("typeScriptOsdk"),
            typeScriptOsdk: z.object({
                functionName: z.string(),
                sourceProvenance: z
                    .object({ type: z.literal("stemma"), stemma: z.object({ commitHash: z.string() }) })
                    .nullish(),
                artifact: z.object({
                    image: z.object({
                        repositoryRid: z.string(),
                        image: z.object({ name: z.string(), tagOrDigest: z.object({ tag: z.string() }) }),
                    }),
                }),
            }),
        }),
    }),
});
function compare(a: string, b: string) {
    const right = b.split(".");
    for (const [i, part] of a.split(".").entries()) {
        const delta = BigInt(part) - BigInt(right[i]!);
        if (delta !== 0n) return delta < 0n ? -1 : 1;
    }
    return 0;
}
function increment(current: string) {
    const [major, minor, patch] = current.split(".");
    return major + "." + minor + "." + String(BigInt(patch!) + 1n);
}

async function nextVersion(client: Registry, publication: Publication, fn: PublishedFunction, image: Image) {
    const { ontologyRid, repositoryRid, version } = publication;
    const { externalId, name } = fn;
    const result = await client.json(
        "validate the API name " + name,
        functionsPath + "/batch/apiName/validate",
        validation,
        { requests: [{ apiName: name, apiNameLocator: { externalId, ontologyRid } }] }
    );
    if (result.responses[0]!.apiName !== name) throw new Error("Unexpected function name resolution.");
    const {
        responses: [match],
    } = await client.json("identify " + name, functionsPath + "/batch/identifiers", candidates, {
        requests: [externalId],
    });
    const pinned = fn.id?.startsWith("ri.function-registry.") ? fn.id : undefined;
    if (pinned && pinned !== match?.rid)
        throw new Error("The pinned Foundry function identity changed for " + name + ".");
    if (!match) return { rid: undefined, version: version ?? "0.1.0" };
    const { rid, apiName, ontologyBindings } = match;
    const path = functionsPath + "/" + identifier(rid);
    const existing = match.externalId.stemmaTypeScriptOsdk;
    if (
        existing.repositoryRid !== repositoryRid ||
        existing.filePath !== externalId.stemmaTypeScriptOsdk.filePath ||
        existing.functionName !== name ||
        (apiName && apiName !== name) ||
        ontologyBindings.some((id) => id !== ontologyRid)
    )
        throw new Error("The existing function has a different identity or ontology binding.");
    const all: string[] = [];
    let pageToken: string | null | undefined;
    const seen = new Set<string>();
    do {
        const page = await client.json("list versions of " + name, path + "/versions", versions, {
            pageToken,
        });
        all.push(...page.versions);
        pageToken = page.pageToken;
        if (pageToken) {
            if (seen.has(pageToken)) throw new Error("Unexpected repeated version page.");
            seen.add(pageToken);
        }
    } while (pageToken);
    const current = all.sort(compare).at(-1);
    if (!current) return { rid, version: version ?? "0.1.0" };
    if (apiName !== name || !ontologyBindings.includes(ontologyRid))
        throw new Error("Refusing to rebind an existing Foundry function.");
    const { spec } = await client.json(
        "inspect the latest version of " + name,
        path + "/specs/" + current,
        published
    );
    const locator = spec.locator.typeScriptOsdk;
    const artifact = locator.artifact.image;
    const tag = artifact.image.tagOrDigest.tag;
    if (
        locator.functionName !== name ||
        artifact.repositoryRid !== repositoryRid ||
        artifact.image.name !== image.image.name ||
        spec.version !== current ||
        (!pinned && !/^party-stack-v1-[a-f0-9]{64}$/.test(tag))
    )
        throw new Error("Pin the existing Foundry function RID as the function ID to adopt " + name + ".");
    const order = version ? compare(version, current) : 0;
    const ids = sourceIds(fn);
    if (
        order === 0 &&
        tag === image.tag &&
        locator.sourceProvenance?.stemma.commitHash === image.sourceProvenance.stemma.commitHash &&
        (spec.documentation ?? undefined) === fn.documentation &&
        spec.disableNetworkAccess === (ids.length === 0) &&
        JSON.stringify(spec.sourceConnections.map((s) => s.rid).sort()) === JSON.stringify(ids)
    )
        return undefined;
    if (version && order <= 0)
        throw new Error("Choose a newer release version for " + name + ". Foundry versions are immutable.");
    return { rid, version: version ?? increment(current) };
}

async function register(
    client: Registry,
    publication: Publication,
    fn: PublishedFunction,
    image: Image,
    update: { rid: string | undefined; version: string }
) {
    const { ontologyRid, repositoryRid } = publication;
    const { externalId, name, displayName, documentation, inputs, output } = fn;
    const { version } = update;
    await upload(client, repositoryRid, image);
    const rid =
        update.rid ??
        (
            await client.json("create " + name, functionsPath, z.object({ rid: z.string() }), {
                securityRid: repositoryRid,
                displayName,
                externalId,
            })
        ).rid;
    const connections = sourceIds(fn);
    const locator = {
        type: "typeScriptOsdk",
        typeScriptOsdk: {
            functionName: name,
            artifact: { type: "image", image: { repositoryRid, image: image.image } },
            sourceProvenance: image.sourceProvenance,
            additionalArtifacts: [],
        },
    };
    const { spec } = await client.json(
        "register " + name,
        functionsPath + "/" + identifier(rid) + "/specs",
        published,
        {
            version,
            locator,
            documentation,
            apiName: name,
            ontologyBindings: [ontologyRid],
            inputs,
            output,
            contracts: [],
            customTypes: {},
            sourceConnections: connections.map((rid) => ({ rid })),
            disableNetworkAccess: !connections.length,
            ...(connections.length && {
                experimental: {
                    foundryAccess: connections.map((rid) => ({
                        type: "magritteSource",
                        magritteSource: { locator: { magritteSourceRid: rid } },
                    })),
                },
            }),
            typeCategories: [],
            typeReferences: {},
        }
    );
    if (
        spec.version !== version ||
        spec.locator.typeScriptOsdk.artifact.image.image.tagOrDigest.tag !== image.tag
    )
        throw new Error("Foundry returned a different function version for " + name + ".");
}

/** Each function version is immutable. Validate the entire set first. A retry
 * after a partial registration skips versions already serving these bytes. */
export async function publish(
    publication: Publication,
    baseUrl: string,
    fetch: typeof globalThis.fetch,
    signal: AbortSignal
) {
    const client = registry(publication, baseUrl, fetch, signal);
    await checkSources(client, publication);
    const runtime = await loadRuntime(client, publication);
    const changes = [];
    for (const fn of publication.functions) {
        signal.throwIfAborted();
        const image = await assemble(runtime, fn, publication.ontologyRid);
        const update = await nextVersion(client, publication, fn, image);
        if (update) changes.push({ fn, image, update });
    }
    for (const { fn, image, update } of changes) {
        signal.throwIfAborted();
        await register(client, publication, fn, image, update);
    }
    return { id: publication.id, changed: !!changes.length };
}
