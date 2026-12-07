import { providers, state } from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Cache from "./worker.js";

export default Alchemy.Stack(
    "remote-task-cache-example",
    { providers: providers(), state: state() },
    Effect.gen(function* () {
        const cache = yield* Cache;
        return { url: cache.url };
    })
);
