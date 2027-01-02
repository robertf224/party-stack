import { service } from "../utils/service.js";
import type { Publication } from "./plan.js";

/** Direct deployments use the same registry and artifact services as a
 * TypeScript v2 build. These endpoints are specific to Foundry. */
export const functionsPath = "/function-registry/api/functions";
export const imageName = "functions/typescript-functions";
export const dockerPath = "/artifacts/api/docker/release/v2/" + imageName;
export const manifestType = "application/vnd.docker.distribution.manifest.v2+json";

export function registry(
    publication: Publication,
    baseUrl: string,
    fetch: typeof globalThis.fetch,
    signal: AbortSignal
) {
    return {
        headers: { "X-Artifacts-Basic-Username": publication.repositoryRid },
        ...service(baseUrl, fetch, signal),
    };
}
export type Registry = ReturnType<typeof registry>;
