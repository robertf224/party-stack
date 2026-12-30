import { usesActionState } from "@party-stack/ontology-spec";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { actionOwner } from "@party-stack/ontology-storage/module";
import { Effect, Schema } from "effect";
import { encryptedParameterCodec, type EncryptRequest } from "./encrypted.js";
import { BackendError } from "./errors.js";
import { CurrentUser } from "./policy.js";
import type { ReleaseManifest } from "@party-stack/ontology-spec";
import type { Encrypted } from "@party-stack/ontology-spec/values";
import type { EncryptedValuesService } from "@party-stack/ontology-storage/encrypted";

type Actor = string | number;
export type EncryptionFor = (
    owner: string,
    input?: { user: Actor; actionType: string; parameter: string }
) => EncryptedValuesService;
const invalid = () =>
    new BackendError({
        operation: "encrypt",
        kind: "InvalidRequest",
        retryable: false,
        message: "Expected a valid encrypted action input.",
    });

/** The encryption domain separates submitted parameters from stored
 * properties, other parameters and other callers, even in the same module.
 * No caller-supplied type, account or encryption namespace is trusted. */
export function parameterEncryption(manifest: ReleaseManifest, scope: EncryptionFor) {
    return Effect.fn("Backend.encrypt")(function* ({ actionType, parameter, value }: EncryptRequest) {
        const user = yield* CurrentUser;
        if (user === undefined)
            return yield* new BackendError({
                operation: "encrypt",
                kind: "Unauthenticated",
                retryable: false,
                message: "Sign in to encrypt an action input.",
            });
        if (!usesActionState(manifest.implementation?.actionTypes?.[actionType])) return yield* invalid();
        const { encoded, owner } = yield* Effect.try({
            try: () => ({
                encoded: encryptedParameterCodec(manifest.ontology, { actionType, parameter }).encode(value),
                owner: actionOwner(manifest, { actionType }).id,
            }),
            catch: invalid,
        });
        return yield* scope(owner, { user, actionType, parameter })
            .encrypt(Schema.Unknown, encoded)
            .pipe(
                Effect.mapError(
                    () =>
                        new BackendError({
                            operation: "encrypt",
                            kind: "Unavailable",
                            retryable: false,
                            message: "Unable to encrypt input.",
                        })
                )
            );
    });
}

/** Verify all sealed inputs before entering the implementation. The guest
 * only receives handles. Decryption still requires explicit access. */
export function actionInputs(manifest: ReleaseManifest, actionType: string, owner: string) {
    const ir = manifest.ontology;
    const codecs = ir.actionTypes
        .find((a) => a.name === actionType)!
        .parameters.flatMap((p) => {
            let type = resolveType(ir, p.type);
            while (type.kind === "optional") type = resolveType(ir, type.value.type);
            if (type.kind !== "encrypted") return [];
            return [
                { parameter: p.name, codec: encryptedParameterCodec(ir, { actionType, parameter: p.name }) },
            ];
        });
    const denied = () =>
        new BackendError({
            operation: "applyAction",
            kind: "Forbidden",
            actionOutcome: "not-committed",
            retryable: false,
            message: "Invalid encrypted action input.",
        });
    return Effect.fnUntraced(function* (
        scope: EncryptionFor | undefined,
        user: Actor | undefined,
        parameters: Record<string, unknown>
    ) {
        const authorized = new Map<string, unknown>();
        for (const { parameter, codec } of codecs) {
            const handle = parameters[parameter] as Encrypted | undefined;
            if (handle === undefined) continue;
            if (!scope || user === undefined || handle.source || !handle.ciphertext) return yield* denied();
            const encoded = yield* scope(owner, { user, actionType, parameter })
                .decrypt(Schema.Unknown, handle)
                .pipe(Effect.mapError(denied));
            authorized.set(
                handle.ciphertext,
                yield* Effect.try({ try: () => codec.decode(encoded), catch: denied })
            );
        }
        return authorized;
    });
}
