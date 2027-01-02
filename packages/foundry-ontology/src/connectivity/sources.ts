import { z } from "zod";
import type { Service } from "../utils/service.js";
import type { FoundrySource } from "./ontology.js";

export const policyRids = z
    .array(z.string().regex(/^ri\.[\w-]+\.[\w-]*\.[\w-]+\.[\w.-]+$/))
    .refine((values) => new Set(values).size === values.length);
export const sourceRid = z.string().regex(/^ri\.magritte\.[\w-]*\.source\.[\w-]+$/);

const connection = z.object({
    rid: sourceRid,
    exportSettings: z.object({
        exportsEnabled: z.boolean(),
        exportEnabledWithoutMarkingsValidation: z.boolean(),
    }),
    worker: z.object({ type: z.literal("foundryWorker"), networkEgressPolicyRids: policyRids }),
    configuration: z.object({
        type: z.literal("rest"),
        domains: z.array(z.object({ scheme: z.string(), host: z.string(), port: z.number() })),
    }),
});
const restrictions = z.object({
    results: z.record(z.string(), z.object({ enabled: z.array(z.object({ type: z.string() })) })),
});

export const coordinator = "/magritte-coordinator/api";
export const imports = coordinator + "/code-resource-source-import/sources";
export const connections = "/api/v2/connectivity/connections/";

/** A Foundry worker may already name a pending, paused or revoked policy.
 * Only the enrollment can decide whether an attachment permits traffic. */
export async function readConnection(client: Service, { rid, origin }: FoundrySource) {
    if (!sourceRid.safeParse(rid).success) throw new Error("Expected a Foundry Data Connection RID.");
    const info = await client.json("read an HTTPS source", connections + rid, connection);
    const [domain] = info.configuration.domains;
    const url = new URL(origin);
    if (
        info.rid !== rid ||
        url.protocol !== "https:" ||
        url.origin !== origin ||
        !domain ||
        info.configuration.domains.length !== 1 ||
        domain.scheme !== "HTTPS" ||
        domain.host !== url.hostname ||
        domain.port !== Number(url.port || 443)
    )
        throw new Error("The Foundry REST source must match exactly one configured HTTPS origin.");
    return {
        rid,
        origin,
        policyRids: info.worker.networkEgressPolicyRids.sort(),
        exportsEnabled: info.exportSettings.exportsEnabled,
        exportEnabledWithoutMarkingsValidation: info.exportSettings.exportEnabledWithoutMarkingsValidation,
    };
}

/** Read import settings in batches of at most 100. Missing settings are
 * unknown, never a default that can be written back to Foundry. */
export async function readImports(client: Service, sources: readonly FoundrySource[]) {
    const result = new Map<string, boolean>();
    for (let i = 0; i < sources.length; i += 100) {
        const group = sources.slice(i, i + 100).map((s) => s.rid);
        const permissions = await client.json(
            "verify source import permissions",
            imports + "/usage-restrictions/bulk",
            restrictions,
            { sourceRids: group },
            { method: "PUT" }
        );
        for (const rid of group) {
            const value = permissions.results[rid];
            if (!value) throw new Error("Foundry omitted source import permissions.");
            result.set(
                rid,
                value.enabled.some((x) => x.type === "stemmaRepository")
            );
        }
    }
    return result;
}

export async function readSources(client: Service, sources: readonly FoundrySource[]) {
    const rows = [];
    for (const source of sources) {
        const { rid, origin, exportsEnabled, policyRids } = await readConnection(client, source);
        rows.push({ rid, origin, exportsEnabled, policyRids });
    }
    const enabled = await readImports(client, sources);
    return rows.map((row) => ({ ...row, repositoryImportsEnabled: enabled.get(row.rid)! }));
}
