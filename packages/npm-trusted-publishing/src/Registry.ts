import { Config, Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient } from "effect/http";
import { NpmError } from "./Errors.js";

const REGISTRY = "https://registry.npmjs.org";

/** The registry's path segment for a package name: `@scope%2Fname`. */
const escape = (name: string) => name.replace("/", "%2F");

/** Whether npm would let a GitHub Actions job publish a package through trusted publishing. */
export type Exchange =
    | { readonly trusted: true }
    | { readonly trusted: false; readonly status: number; readonly message: string };

const Packument = Schema.Struct({ versions: Schema.Record(Schema.String, Schema.Unknown) });

/** The latest version's manifest. `_npmUser.trustedPublisher` is set when trusted publishing released it. */
const LatestManifest = Schema.Struct({
    version: Schema.String,
    _npmUser: Schema.optional(
        Schema.Struct({ trustedPublisher: Schema.optional(Schema.Struct({ id: Schema.String })) })
    ),
});

const Attestations = Schema.Struct({
    attestations: Schema.Array(
        Schema.Struct({
            predicateType: Schema.String,
            bundle: Schema.Struct({ dsseEnvelope: Schema.Struct({ payload: Schema.String }) }),
        })
    ),
});

/** The parts of a SLSA provenance statement that name the workflow that built a release. */
const Provenance = Schema.fromJsonString(
    Schema.Struct({
        predicate: Schema.Struct({
            buildDefinition: Schema.Struct({
                externalParameters: Schema.Struct({
                    workflow: Schema.Struct({ repository: Schema.String, path: Schema.String }),
                }),
            }),
        }),
    })
);

const SLSA_PROVENANCE = "https://slsa.dev/provenance/v1";

/** The GitHub repository and workflow file that released a version through trusted publishing. */
export interface TrustedRelease {
    /** As owner/name. */
    readonly repository: string;
    /** The workflow's file name, such as publish.yml. */
    readonly workflow: string;
}
const ErrorBody = Schema.Struct({
    message: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
});

/** The public npm registry, over HTTP. */
export class NpmRegistry extends Context.Service<
    NpmRegistry,
    {
        /** The versions npm has of a package, or none when the package doesn't exist. */
        readonly versions: (name: string) => Effect.Effect<Option.Option<ReadonlyArray<string>>, NpmError>;
        /**
         * Exchanges a GitHub Actions OIDC token for a publish token, the way `npm publish` does. It
         * succeeds only when the package has a trusted publisher that matches the job.
         */
        readonly exchange: (name: string, idToken: string) => Effect.Effect<Exchange, NpmError>;
        /**
         * Where the latest version came from, when trusted publishing released it from GitHub Actions,
         * read from its public provenance. It needs no login, unlike `npm trust list`.
         */
        readonly trustedRelease: (name: string) => Effect.Effect<Option.Option<TrustedRelease>, NpmError>;
    }
>()("@party-stack/npm-trusted-publishing/NpmRegistry") {
    static readonly layer = Layer.effect(
        NpmRegistry,
        Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient;
            const unreachable = (error: { readonly message: string }) =>
                new NpmError({ message: `Could not reach the npm registry: ${error.message}` });

            const versions = Effect.fnUntraced(function* (name: string) {
                const response = yield* client
                    .get(`${REGISTRY}/${escape(name)}`, {
                        // The abbreviated document, which still lists every version.
                        headers: { accept: "application/vnd.npm.install-v1+json" },
                    })
                    .pipe(Effect.mapError(unreachable));
                if (response.status === 404) return Option.none<ReadonlyArray<string>>();
                if (response.status !== 200) {
                    return yield* new NpmError({
                        message: `The npm registry answered ${response.status} for ${name}`,
                    });
                }
                const packument = yield* response.json.pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(Packument)),
                    Effect.mapError(
                        () => new NpmError({ message: `The npm registry's answer for ${name} didn't parse` })
                    )
                );
                return Option.some(Object.keys(packument.versions));
            });

            const exchange = Effect.fnUntraced(function* (name: string, idToken: string) {
                const response = yield* client
                    .post(`${REGISTRY}/-/npm/v1/oidc/token/exchange/package/${escape(name)}`, {
                        headers: { authorization: `Bearer ${idToken}` },
                    })
                    .pipe(Effect.mapError(unreachable));
                if (response.status >= 200 && response.status < 300) return { trusted: true } as const;
                const body = yield* response.json.pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(ErrorBody)),
                    Effect.orElseSucceed(() => ({ message: undefined, error: undefined }))
                );
                return {
                    trusted: false,
                    status: response.status,
                    message: body.message ?? body.error ?? `HTTP ${response.status}`,
                } as const;
            });

            const getJson = <S extends Schema.Top>(url: string, schema: S, what: string) =>
                Effect.gen(function* () {
                    const response = yield* client.get(url).pipe(Effect.mapError(unreachable));
                    if (response.status === 404) return Option.none<S["Type"]>();
                    if (response.status !== 200) {
                        return yield* new NpmError({
                            message: `The npm registry answered ${response.status} for ${what}`,
                        });
                    }
                    return Option.some(
                        yield* response.json.pipe(
                            Effect.flatMap(Schema.decodeUnknownEffect(schema)),
                            Effect.mapError(
                                () =>
                                    new NpmError({
                                        message: `The npm registry's answer for ${what} didn't parse`,
                                    })
                            )
                        )
                    );
                });

            const trustedRelease = Effect.fnUntraced(function* (name: string) {
                const latest = yield* getJson(
                    `${REGISTRY}/${escape(name)}/latest`,
                    LatestManifest,
                    `${name}@latest`
                );
                if (Option.isNone(latest) || latest.value._npmUser?.trustedPublisher?.id !== "github") {
                    return Option.none<TrustedRelease>();
                }
                const version = `${name}@${latest.value.version}`;
                const attestations = yield* getJson(
                    `${REGISTRY}/-/npm/v1/attestations/${escape(name)}@${latest.value.version}`,
                    Attestations,
                    `${version}'s attestations`
                );
                const provenance = Option.flatMap(attestations, ({ attestations }) =>
                    Option.fromNullishOr(
                        attestations.find((entry) => entry.predicateType === SLSA_PROVENANCE)
                    )
                );
                if (Option.isNone(provenance)) return Option.none<TrustedRelease>();
                const statement = yield* Schema.decodeUnknownEffect(Provenance)(
                    Buffer.from(provenance.value.bundle.dsseEnvelope.payload, "base64").toString("utf8")
                ).pipe(
                    Effect.mapError(() => new NpmError({ message: `${version}'s provenance didn't parse` }))
                );
                const { repository, path } = statement.predicate.buildDefinition.externalParameters.workflow;
                return Option.some({
                    repository: repository.replace(/^https:\/\/github\.com\//, ""),
                    workflow: path.split("/").pop() ?? path,
                });
            });

            return NpmRegistry.of({ versions, exchange, trustedRelease });
        })
    );
}

const IdTokenResponse = Schema.Struct({ value: Schema.String });

/** GitHub Actions' OIDC tokens, for jobs with `id-token: write`. */
export class GitHubOidc extends Context.Service<
    GitHubOidc,
    {
        /** A token for npm's audience, or none outside GitHub Actions or without `id-token: write`. */
        readonly npmIdToken: Effect.Effect<Option.Option<string>, NpmError>;
    }
>()("@party-stack/npm-trusted-publishing/GitHubOidc") {
    static readonly layer = Layer.effect(
        GitHubOidc,
        Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient;
            const npmIdToken = Effect.gen(function* () {
                const url = yield* Config.option(Config.String("ACTIONS_ID_TOKEN_REQUEST_URL"));
                const token = yield* Config.option(Config.Redacted("ACTIONS_ID_TOKEN_REQUEST_TOKEN"));
                if (Option.isNone(url) || Option.isNone(token)) return Option.none<string>();
                const request = new URL(url.value);
                request.searchParams.set("audience", `npm:${new URL(REGISTRY).hostname}`);
                const response = yield* client
                    .get(request, { headers: { authorization: `Bearer ${Redacted.value(token.value)}` } })
                    .pipe(
                        Effect.mapError(
                            (error) =>
                                new NpmError({
                                    message: `Could not get a GitHub OIDC token: ${error.message}`,
                                })
                        )
                    );
                if (response.status !== 200) {
                    return yield* new NpmError({
                        message: `GitHub answered ${response.status} when asked for an OIDC token`,
                    });
                }
                const body = yield* response.json.pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(IdTokenResponse)),
                    Effect.mapError(
                        () => new NpmError({ message: "GitHub's OIDC token response didn't parse" })
                    )
                );
                return Option.some(body.value);
            }).pipe(
                Effect.catchTag("ConfigError", (error) =>
                    Effect.fail(
                        new NpmError({ message: `Could not read GitHub's OIDC settings: ${error.message}` })
                    )
                )
            );
            return GitHubOidc.of({ npmIdToken });
        })
    );
}
