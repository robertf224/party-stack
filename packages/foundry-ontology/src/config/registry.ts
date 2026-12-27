import { z } from "zod";
import type { Publication } from "./plan.js";

/** Direct deployments use the same registry and artifact services as a
 * TypeScript v2 build. These endpoints are specific to Foundry. */
export const functionsPath = "/function-registry/api/functions";
export const imageName = "functions/typescript-functions";
export const dockerPath = "/artifacts/api/docker/release/v2/" + imageName;
export const manifestType = "application/vnd.docker.distribution.manifest.v2+json";
const problem = z.object({ errorName: z.string().regex(/^[\w:.+-]+$/) });

export function registry(
    publication: Publication,
    baseUrl: string,
    fetch: typeof globalThis.fetch,
    signal: AbortSignal
) {
    const origin = new URL(baseUrl);
    if (origin.protocol !== "https:" || origin.username || origin.password)
        throw new Error("Expected an HTTPS Foundry target.");
    const headers = { "X-Artifacts-Basic-Username": publication.repositoryRid };
    async function request(operation: string, path: string, options: RequestInit) {
        const response = await fetch(new URL(path, origin.origin), {
            ...options,
            signal,
            redirect: "error",
        }).catch(() => {
            throw new Error("Foundry could not " + operation + ".");
        });
        if (!response.ok) {
            // Never expose server-provided diagnostic text or invocation details.
            const detail = problem.safeParse(await response.json().catch(() => undefined));
            throw new Error(
                "Foundry could not " +
                    operation +
                    " (HTTP " +
                    response.status +
                    (detail.success ? ", " + detail.data.errorName : "") +
                    ")."
            );
        }
        return response;
    }
    async function json<T>(
        operation: string,
        path: string,
        schema: z.ZodType<T>,
        body?: unknown,
        options: { method?: string; headers?: Record<string, string> } = {}
    ) {
        const response = await request(operation, path, {
            method: body === undefined ? "GET" : "POST",
            ...options,
            headers: { "content-type": "application/json", ...options.headers },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const parsed = schema.safeParse(await response.json().catch(() => undefined));
        if (!parsed.success)
            throw new Error("Unexpected Foundry response while trying to " + operation + ".");
        return parsed.data;
    }
    return { headers, request, json };
}
export type Registry = ReturnType<typeof registry>;
