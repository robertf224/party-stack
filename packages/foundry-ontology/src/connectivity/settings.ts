import { BackendError } from "@party-stack/ontology-backend";
import { z } from "zod";
import { ServiceError, type Service } from "../utils/service.js";
import {
    connections,
    coordinator,
    imports,
    policyRids,
    readConnection,
    readImports,
    sourceRid,
} from "./sources.js";
import type { FoundrySource } from "./ontology.js";

const toggle = z.strictObject({ source: sourceRid, enabled: z.boolean() });
export const settingChange = z.discriminatedUnion("name", [
    z.object({
        name: z.literal("setSourceEgressPolicies"),
        parameters: z.strictObject({
            source: sourceRid,
            expected: policyRids,
            policies: policyRids,
        }),
    }),
    z.object({ name: z.literal("setSourceRepositoryImports"), parameters: toggle }),
    z.object({ name: z.literal("setSourceExports"), parameters: toggle }),
]);
export const settings = new Set<string>(settingChange.options.map((option) => option.shape.name.value));

export function rejected(message: string, kind: BackendError["kind"] = "InvalidRequest") {
    return new BackendError({
        operation: "foundry.connectivity",
        kind,
        message,
        retryable: false,
        actionOutcome: "not-committed",
    });
}

const kinds: Record<number, BackendError["kind"]> = {
    400: "InvalidRequest",
    401: "Unauthenticated",
    403: "Forbidden",
    404: "NotFound",
    409: "Conflict",
    422: "InvalidRequest",
    429: "RateLimited",
};
export function failure(cause: unknown, phase: "query" | "before" | "write" | "after") {
    if (cause instanceof BackendError && phase === "before") return cause;
    const status = cause instanceof ServiceError ? cause.status : undefined;
    const rejection = status !== undefined ? kinds[status] : undefined;
    const unknown = phase === "after" || (phase === "write" && !rejection);
    const kind = rejection ?? (cause instanceof ServiceError ? "Unavailable" : "InvalidResponse");
    return new BackendError({
        operation: "foundry.connectivity",
        kind,
        retryable: phase === "query" && (kind === "RateLimited" || kind === "Unavailable"),
        message: unknown
            ? "Could not confirm the Foundry source update. Inspect the source before retrying."
            : "Foundry source request failed" + (status ? " (HTTP " + status + ")" : "") + ".",
        ...(phase !== "query" && {
            actionOutcome: unknown ? ("unknown" as const) : ("not-committed" as const),
        }),
    });
}

const same = (left: readonly string[], right: readonly string[]) =>
    left.length === right.length && left.every((item, i) => item === right[i]);

/** Foundry has three separate permissions for these writes. A policy
 * attachment never turns on another permission. No full source config,
 * credentials or authentication fields are sent back to the server. */
export async function applySetting(
    client: Service,
    source: FoundrySource,
    input: z.infer<typeof settingChange>
) {
    let phase: "before" | "write" | "after" = "before";
    async function write(path: string, body: unknown, method = "PUT") {
        phase = "write";
        const response = await client.request("change source settings", path, {
            method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        phase = "after";
        // A patch can return a complete source. Discard it. Confirm only
        // the requested setting, using the same projection as reads.
        await response.body?.cancel().catch(() => undefined);
    }
    const read = () => readConnection(client, source);
    try {
        const current = await read();
        const rid = source.rid;
        switch (input.name) {
            case "setSourceEgressPolicies": {
                // Magritte replaces the whole set, with no conditional-write
                // parameter. Reject stale reviews, including stale removals.
                const { expected, policies } = input.parameters;
                if (!same(current.policyRids, expected.sort()))
                    throw rejected("Source policies changed since review.", "Conflict");
                if (same(current.policyRids, policies.sort())) return;
                await write(coordinator + "/source-store/v2/sources/" + rid, {
                    patchRuntimePlatformRequest: {
                        type: "patchCloudRuntimePlatform",
                        patchCloudRuntimePlatform: {
                            updatedNetworkEgresses: policies,
                            removedSecrets: [],
                            secretsToUpdate: {},
                        },
                    },
                });
                if (same((await read()).policyRids, policies)) return;
                break;
            }
            case "setSourceRepositoryImports": {
                const allowed = async () => (await readImports(client, [source])).get(rid);
                const { enabled } = input.parameters;
                if ((await allowed()) === enabled) return;
                const repository = [{ type: "stemmaRepository", stemmaRepository: {} }];
                await write(imports + "/" + rid + "/usage-restrictions", {
                    toEnable: enabled ? repository : [],
                    toRestrict: enabled ? [] : repository,
                });
                if ((await allowed()) === enabled) return;
                break;
            }
            case "setSourceExports": {
                const { enabled } = input.parameters;
                if (current.exportsEnabled === enabled) return;
                if (current.exportEnabledWithoutMarkingsValidation)
                    throw rejected(
                        "Manage exceptional export settings directly in Foundry.",
                        "NotImplemented"
                    );
                await write(
                    connections + rid + "/updateExportSettings",
                    {
                        exportSettings: {
                            exportsEnabled: enabled,
                            exportEnabledWithoutMarkingsValidation: false,
                        },
                    },
                    "POST"
                );
                if ((await read()).exportsEnabled === enabled) return;
                break;
            }
        }
        throw new Error("Unconfirmed source update");
    } catch (cause) {
        throw failure(cause, phase);
    }
}
