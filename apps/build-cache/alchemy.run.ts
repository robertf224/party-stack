import { providers, state } from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import BuildCache from "./src/worker.js";

/** Build infrastructure shared by party-stack's CI jobs. */
export default Alchemy.Stack(
    "party-stack-build",
    { providers: providers(), state: state() },
    Effect.gen(function* () {
        const cache = yield* BuildCache;
        return { url: cache.url };
    })
);
