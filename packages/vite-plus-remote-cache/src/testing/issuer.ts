import { Effect, Layer, Redacted, Schema } from "effect";
import { Jwk, Jwks, Jwt } from "effect/jose";
import { cryptoLayer, GITHUB_ISSUER } from "../Access.js";

const Claims = Schema.Record(Schema.String, Schema.Json);

/** The test repository that projects let store. */
export const REPOSITORY = { repositoryId: "1001", repositoryOwnerId: "2002" };

/** Claims of a push to `main` of {@link REPOSITORY}. */
const defaultClaims = {
    repository_id: REPOSITORY.repositoryId,
    repository_owner_id: REPOSITORY.repositoryOwnerId,
    repository_visibility: "private",
    ref: "refs/heads/main",
    ref_type: "branch",
    event_name: "push",
};

/**
 * Stands in for GitHub's OIDC issuer: one RS256 key that signs tokens, and a key set with
 * its public half that servers verify them against.
 */
export const makeIssuer = () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const pair = yield* Jwk.generateKeyPair({ algorithm: "RS256", kid: "test" });
            const privateKey = yield* Jwk.importPrivate(pair.privateKey, "RS256");
            const keySet = { keys: [pair.publicKey] };
            const sign = (audience: string, claims: Record<string, Schema.Json> = {}) => {
                const now = Math.floor(Date.now() / 1000);
                return Effect.runPromise(
                    Jwt.sign(
                        Claims,
                        {
                            iss: GITHUB_ISSUER,
                            aud: audience,
                            iat: now,
                            exp: now + 300,
                            ...defaultClaims,
                            ...claims,
                        },
                        privateKey,
                        { kid: "test" }
                    ).pipe(Effect.map(Redacted.value), Effect.provide(cryptoLayer))
                );
            };
            /** Verification services that trust only this issuer's key. */
            const layer = Layer.mergeAll(Jwks.layerLocal(keySet), cryptoLayer);
            return { keySet, layer, sign };
        }).pipe(Effect.provide(cryptoLayer))
    );
