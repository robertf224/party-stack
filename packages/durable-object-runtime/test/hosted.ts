import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { providerEnvironment } from "@party-stack/ontology-host/projection";
import { guestAction } from "@party-stack/ontology-storage/module";
import { workflowOntology } from "@party-stack/workflows";
import { DurableObject } from "cloudflare:workers";
import { Effect, Scope } from "effect";
import { makeDurableObjectEndpoint, type ObjectInvocation } from "../src/hosting.js";
import { release as egressRelease, handler } from "./egressFixture.js";
import { imports as dependencies, release } from "./pad.js";
import type { OntologyReference } from "@party-stack/ontology-spec";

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
                        installedBy: "service",
                        functions: {
                            externalFunctions: {
                                preview: {
                                    version: "1",
                                    run: (_, { notes }) =>
                                        Effect.scoped(
                                            Effect.gen(function* () {
                                                const { env, open } = yield* providerEnvironment({
                                                    imports: dependencies,
                                                });
                                                const view = yield* open(
                                                    (notes as OntologyReference | undefined) ?? env.upstream
                                                );
                                                const { rows } = yield* readObjects(
                                                    view.backend,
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
    // Inspect only the public workflow surface in this fixture.
    async workflowStatuses(user: string) {
        const { openExport } = await this.#ready;
        return Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const view = yield* openExport(workflowOntology, user);
                    const snapshot = yield* readObjects(view.backend, objectSubset("WorkflowRun"));
                    return snapshot.rows.map(({ value }) => String(value.status));
                })
            )
        );
    }
    async alarm() {
        await Effect.runPromise((await this.#ready).alarm);
    }
}

export class HostedEgress extends DurableObject<unknown> {
    readonly #ready: Promise<Effect.Success<ReturnType<typeof makeDurableObjectEndpoint>>>;
    constructor(state: DurableObjectState, env: unknown) {
        super(state, env);
        this.#ready = state.blockConcurrencyWhile(() =>
            Effect.runPromise(
                Effect.gen(function* () {
                    const scope = yield* Scope.make();
                    return yield* makeDurableObjectEndpoint({
                        objectId: state.id.toString(),
                        storage: state.storage,
                        release: egressRelease,
                        installedBy: "service",
                        functions: {
                            loadJavaScript: () =>
                                Effect.succeed({
                                    request: handler.functions.request.run,
                                    notify: guestAction(async (_, ctx) => {
                                        if (ctx.user !== "service" || ctx.invokedBy !== "alice")
                                            throw new Error("Unexpected identity");
                                        const owner: unknown = ctx.env.owner;
                                        if (owner !== "service") throw new Error("Wrong runtime import.");
                                        const api = await ctx.egress.open(ctx.env.team!);
                                        return (await api.fetch("/api/team")).text();
                                    }),
                                    record: guestAction(async (_, ctx) => {
                                        if (ctx.env.directory) throw new Error("Unexpected function grant.");
                                        const response = await (
                                            await ctx.egress.open(ctx.env.audit!)
                                        ).fetch("/audit", {
                                            method: "POST",
                                            body: "recorded",
                                        });
                                        return response.text();
                                    }),
                                }),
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
