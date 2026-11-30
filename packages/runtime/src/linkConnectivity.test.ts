import { Effect, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { INTERNET_LINK, linkConnectivity, makeNetworkConnectivity } from "./NetworkConnectivity.js";

const run = <A>(effect: Effect.Effect<A, never, import("effect").Scope.Scope>) =>
    Effect.runPromise(Effect.scoped(effect));

test("a source on the same device is reachable while every link is down", () =>
    run(
        Effect.gen(function* () {
            const internet = yield* makeNetworkConnectivity(false);
            expect(yield* linkConnectivity({ [INTERNET_LINK]: internet }, []).online).toBe(true);
        })
    ));

test("a source is reached over the internet by default", () =>
    run(
        Effect.gen(function* () {
            const internet = yield* makeNetworkConnectivity(false);
            const reachable = linkConnectivity({ [INTERNET_LINK]: internet });
            expect(yield* reachable.online).toBe(false);
            yield* internet.set(true);
            expect(yield* reachable.online).toBe(true);
        })
    ));

test("a link the platform does not monitor is treated as available", () =>
    run(
        Effect.gen(function* () {
            const internet = yield* makeNetworkConnectivity(false);
            expect(yield* linkConnectivity({ [INTERNET_LINK]: internet }, ["internet", "ble"]).online).toBe(
                true
            );
            expect(yield* linkConnectivity({}).online).toBe(true);
        })
    ));

test("a source reached over several links is reachable while any of them is", () =>
    run(
        Effect.gen(function* () {
            const ble = yield* makeNetworkConnectivity(false);
            const wifi = yield* makeNetworkConnectivity(false);
            const reachable = linkConnectivity({ ble, wifi }, ["ble", "wifi"]);
            const seen: boolean[] = [];
            yield* Stream.runForEach(reachable.changes, (online) =>
                Effect.sync(() => seen.push(online))
            ).pipe(Effect.forkScoped);
            yield* Effect.sleep(5);
            expect(yield* reachable.online).toBe(false);
            yield* wifi.set(true);
            yield* Effect.sleep(5);
            expect(yield* reachable.online).toBe(true);
            yield* ble.set(true);
            yield* wifi.set(false);
            yield* Effect.sleep(5);
            expect(yield* reachable.online).toBe(true);
            yield* ble.set(false);
            yield* Effect.sleep(5);
            expect(yield* reachable.online).toBe(false);
            expect(seen).toEqual([false, true, false]);
        })
    ));
