import { Effect, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { INTERNET, makeNetworkLinks, networkConnectivity } from "./NetworkConnectivity.js";
import type { NetworkLink } from "./types.js";
import type { Scope } from "effect";

const run = <A>(effect: Effect.Effect<A, never, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));
const link = (kind: NetworkLink["kind"], available: boolean, networks = [INTERNET]): NetworkLink => ({
    kind,
    available,
    networks,
});

test("a source on the same device is reachable while every link is down", () =>
    run(
        Effect.gen(function* () {
            const links = yield* makeNetworkLinks([link("wifi", false)]);
            expect(yield* networkConnectivity(links, []).online).toBe(true);
        })
    ));

test("a source is on the internet by default, reachable while a link to it is available", () =>
    run(
        Effect.gen(function* () {
            const links = yield* makeNetworkLinks([link("wifi", false)]);
            const reachable = networkConnectivity(links);
            expect(yield* reachable.online).toBe(false);
            yield* links.set([link("wifi", false), link("cellular", true)]);
            expect(yield* reachable.online).toBe(true);
        })
    ));

test("a network no link reaches is treated as available", () =>
    run(
        Effect.gen(function* () {
            const links = yield* makeNetworkLinks([link("wifi", false)]);
            expect(yield* networkConnectivity(links, ["mesh"]).online).toBe(true);
            expect(yield* networkConnectivity(yield* makeNetworkLinks([])).online).toBe(true);
        })
    ));

test("links reach the networks a deployment says they do", () =>
    run(
        Effect.gen(function* () {
            const links = yield* makeNetworkLinks([link("wifi", true, ["private"]), link("cellular", false)]);
            expect(yield* networkConnectivity(links, ["private"]).online).toBe(true);
            expect(yield* networkConnectivity(links).online).toBe(false);
        })
    ));

test("changes report when reachability flips, not every link update", () =>
    run(
        Effect.gen(function* () {
            const links = yield* makeNetworkLinks([link("wifi", false)]);
            const seen: boolean[] = [];
            yield* Stream.runForEach(networkConnectivity(links).changes, (online) =>
                Effect.sync(() => seen.push(online))
            ).pipe(Effect.forkScoped);
            yield* Effect.sleep(5);
            yield* links.set([link("wifi", true)]);
            yield* Effect.sleep(5);
            yield* links.set([link("wifi", true), link("cellular", true)]);
            yield* Effect.sleep(5);
            yield* links.set([link("wifi", false)]);
            yield* Effect.sleep(5);
            expect(seen).toEqual([false, true, false]);
        })
    ));
