import { objectSubset } from "@party-stack/ontology-backend/subset";
import { moduleBindings } from "@party-stack/ontology-host";
import { DurableObject } from "cloudflare:workers";
import { Effect, Scope } from "effect";
import { makeDurableObjectEndpoint, type ObjectInvocation } from "../src/hosting.js";
import { imports, release } from "./pad.js";

export class HostedPad extends DurableObject<unknown> {
    readonly #ready: Promise<Effect.Success<ReturnType<typeof makeDurableObjectEndpoint>>>;
    constructor(state: DurableObjectState, env: unknown) {
        super(state, env);
        // The code and SQLite storage are local. Initialization never waits on the network.
        this.#ready = state.blockConcurrencyWhile(() =>
            Effect.runPromise(
                Effect.gen(function* () {
                    const scope = yield* Scope.make();
                    return yield* makeDurableObjectEndpoint({
                        objectId: state.id.toString(),
                        storage: state.storage,
                        release,
                        functions: {
                            externalFunctions: {
                                preview: {
                                    version: "1",
                                    run: () =>
                                        Effect.scoped(
                                            Effect.gen(function* () {
                                                const { upstream } = yield* moduleBindings({ imports });
                                                const view = yield* upstream.get();
                                                const { rows } = yield* view.backend.query(
                                                    objectSubset("Line")
                                                );
                                                return rows.map(({ value }) => value.text);
                                            })
                                        ),
                                },
                            },
                        },
                    }).pipe(Scope.provide(scope));
                })
            )
        );
    }
    async ontology(request: Request, invocation: ObjectInvocation) {
        return (await this.#ready).ontology(request, invocation);
    }
    async alarm() {
        await Effect.runPromise((await this.#ready).alarm);
    }
}
