import { Reads, Writes } from "@party-stack/vite-plus-remote-cache";
import { RemoteTaskCache } from "@party-stack/vite-plus-remote-cache/alchemy";

/**
 * party-stack's remote task cache. The repository is public, so anyone may read, and only
 * GitHub Actions runs on `main` may store. The endpoint is
 * `https://build-cache.partystack.dev/projects/party-stack`.
 */
export default RemoteTaskCache("BuildCache", {
    main: import.meta.url,
    workerName: "party-stack-build-cache",
    domain: "build-cache.partystack.dev",
    basePath: "/projects",
    projects: [
        {
            name: "party-stack",
            read: Reads.public,
            write: Writes.githubActions({ repositoryId: "923311076", repositoryOwnerId: "671815" }),
            retentionDays: 30,
        },
    ],
});
