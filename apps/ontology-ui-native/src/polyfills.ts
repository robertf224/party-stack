/**
 * What the in-process scenario needs from the platform, from modules Expo Go ships. A dev build
 * would use `@party-stack/expo-runtime/polyfill` instead.
 */
import { CryptoDigestAlgorithm, digest, getRandomValues, randomUUID } from "expo-crypto";

const crypto = (globalThis.crypto ??= {} as Crypto);
if (typeof crypto.getRandomValues !== "function")
    Object.defineProperty(crypto, "getRandomValues", { value: getRandomValues, configurable: true });
if (typeof crypto.randomUUID !== "function")
    Object.defineProperty(crypto, "randomUUID", { value: randomUUID, configurable: true });
// Actions derive replayable UUIDs from a SHA-256 digest.
if (!crypto.subtle)
    Object.defineProperty(crypto, "subtle", {
        configurable: true,
        value: {
            digest: (algorithm: string | { name: string }, data: BufferSource) => {
                const name = typeof algorithm === "string" ? algorithm : algorithm.name;
                if (name.toUpperCase() !== "SHA-256") throw new Error(`Unsupported digest ${name}.`);
                return digest(CryptoDigestAlgorithm.SHA256, data);
            },
        },
    });
