import { Effect } from "effect";
import { makeHost, type HostOptions } from "./host.js";

const sessions = new Map<symbol, string>();
export function session(user: string) {
    const credential = Symbol();
    sessions.set(credential, user);
    return { credential };
}
export const authenticatedHost = (options: Omit<HostOptions<symbol>, "installation"> = {}) =>
    makeHost({
        ...options,
        installation: {
            authenticate: (credential: symbol) => Effect.succeed(sessions.get(credential)),
            authorize: () => Effect.succeed(true),
        },
    });
