import { providers, state } from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Worker from "./worker.js";

export default Alchemy.Stack(
    "ontology-example",
    { providers: providers(), state: state() },
    Effect.gen(function* () {
        const worker = yield* Worker;
        return { url: worker.url };
    })
);
