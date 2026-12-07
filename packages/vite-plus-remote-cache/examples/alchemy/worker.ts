import { Config, Effect } from "effect";
import { RemoteTaskCache } from "../../src/alchemy/index.js";
import { Reads, Writes } from "../../src/index.js";

/* A private cache for one repository. Read the IDs from `gh api repos/OWNER/NAME --jq '.id, .owner.id'`. */
export default RemoteTaskCache("RemoteTaskCache", {
    main: import.meta.url,
    projects: Effect.gen(function* () {
        const token = yield* Config.Redacted("REMOTE_CACHE_TOKEN");
        const repositoryId = yield* Config.String("REMOTE_CACHE_REPOSITORY_ID");
        const repositoryOwnerId = yield* Config.String("REMOTE_CACHE_REPOSITORY_OWNER_ID");
        return [
            {
                name: "app",
                read: Reads.tokens(token),
                write: Writes.githubActions({ repositoryId, repositoryOwnerId }),
                retentionDays: 30,
            },
        ];
    }),
});
