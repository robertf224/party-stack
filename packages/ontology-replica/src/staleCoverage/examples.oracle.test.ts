import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";
import { run } from "./oracle.js";

// Fixed scenarios for the stale-coverage oracle. See ./oracle.ts.
it.effect("a stale proof past its bound is no longer reported while edits keep dispatching", () =>
    Effect.gen(function* () {
        // Edits keep an action unsettled, which fences installs: a refresh that is due cannot
        // land. The proof it would replace must still expire, not be reported past its bound.
        const agreed = yield* run({
            stale: true,
            poll: true,
            serial: false,
            background: true,
            capture: "end",
            latencyMs: 2_500,
            actionLatencyMs: 1_000,
            editEveryMs: 1_000,
            operations: [
                { kind: "increment", id: "i0" },
                { kind: "edit", id: "i0", value: 0, group: "a" },
                { kind: "pass" },
                { kind: "advance", ms: 1_200 },
                { kind: "increment", id: "i0" },
            ],
        });
        expect(agreed).toBe(true);
    })
);

it.effect("a read during a held refresh of a stale collection is served within the bound", () =>
    Effect.gen(function* () {
        const agreed = yield* run({
            stale: true,
            poll: false,
            serial: false,
            background: false,
            capture: "end",
            operations: [
                { kind: "read", subset: "whole" },
                { kind: "advance", ms: 1_200 },
                { kind: "edit", id: "i0", value: 5, group: "a" },
                { kind: "hold", what: "loads" },
                { kind: "pass" },
                { kind: "read", subset: "point" },
                { kind: "read", subset: "groupA" },
                { kind: "advance", ms: 3_000 },
                { kind: "read", subset: "whole" },
                { kind: "release", order: "newest" },
            ],
        });
        expect(agreed).toBe(true);
    })
);

it.effect("an older fetch that finishes last never replaces a newer row", () =>
    Effect.gen(function* () {
        const agreed = yield* run({
            stale: true,
            poll: false,
            serial: false,
            background: false,
            capture: "start",
            // The group's fetch starts first; the whole collection, which does not wait
            // for it, sees the later edit. Both finish together, in either order.
            operations: [
                { kind: "hold", what: "loads" },
                { kind: "read", subset: "groupA" },
                { kind: "edit", id: "i0", value: 7, group: "a" },
                { kind: "read", subset: "whole" },
                { kind: "release", order: "newest" },
            ],
        });
        expect(agreed).toBe(true);
    })
);

it.effect("a load fetched after a commit waits for its receipt before installing", () =>
    Effect.gen(function* () {
        const agreed = yield* run({
            stale: true,
            poll: false,
            serial: false,
            background: false,
            capture: "end",
            operations: [
                { kind: "read", subset: "whole" },
                { kind: "increment", id: "i0" },
                { kind: "lostReadBack" },
                { kind: "pass" },
                { kind: "advance", ms: 1_200 },
                { kind: "read", subset: "whole" },
                { kind: "pass" },
            ],
        });
        expect(agreed).toBe(true);
    })
);

it.effect("a load in flight across a commit never installs over its unconfirmed receipt", () =>
    Effect.gen(function* () {
        const agreed = yield* run({
            stale: false,
            poll: false,
            serial: false,
            background: true,
            capture: "end",
            // The group's fetch is held while the worker commits an edit to one of its
            // rows and then loses the receipt's read-back.
            operations: [
                { kind: "read", subset: "point" },
                { kind: "hold", what: "loads" },
                { kind: "read", subset: "groupA" },
                { kind: "lostReadBack" },
                { kind: "increment", id: "i0" },
                { kind: "release", order: "oldest" },
                { kind: "advance", ms: 8_000 },
            ],
        });
        expect(agreed).toBe(true);
    })
);

it.effect("coverage confirmed ahead of a corrected clock is not treated as fresh", () =>
    Effect.gen(function* () {
        for (const stale of [false, true]) {
            const agreed = yield* run({
                stale,
                poll: false,
                serial: false,
                background: false,
                capture: "end",
                // Coverage is confirmed at 3 s; after a restart the device clock reads 8 s
                // less, so that coverage looks confirmed in the future. The source changes
                // at once; read 6 s later, the cached row is older than either bound.
                operations: [
                    { kind: "read", subset: "whole" },
                    { kind: "advance", ms: 3_000 },
                    { kind: "read", subset: "whole" },
                    { kind: "reopen", skewMs: -8_000 },
                    { kind: "edit", id: "i0", value: 5, group: "a" },
                    { kind: "advance", ms: 3_000 },
                    { kind: "advance", ms: 3_000 },
                    { kind: "read", subset: "whole" },
                ],
            });
            expect(agreed).toBe(true);
        }
    })
);

it.effect("collected rows take their coverage with them", () =>
    Effect.gen(function* () {
        const agreed = yield* run({
            stale: false,
            poll: false,
            serial: false,
            background: false,
            capture: "end",
            // Nothing protects the collection once its consumer leaves; a later read
            // must load it again rather than trust coverage for rows no longer cached.
            operations: [
                { kind: "read", subset: "whole" },
                { kind: "drop", subset: "whole", collect: true },
                { kind: "read", subset: "whole" },
            ],
        });
        expect(agreed).toBe(true);
    })
);

it.effect("a retried action whose first dispatch may have committed is never shown twice", () =>
    Effect.gen(function* () {
        for (const serial of [false, true]) {
            const agreed = yield* run({
                stale: false,
                poll: false,
                serial,
                background: false,
                capture: "end",
                idempotent: true,
                // The dispatch commits, then times out: the replica retries it later, and
                // a load in between returns the committed row.
                operations: [
                    { kind: "timeoutAction" },
                    { kind: "read", subset: "groupA" },
                    { kind: "increment", id: "i0" },
                    { kind: "pass" },
                    { kind: "read", subset: "whole" },
                ],
            });
            expect(agreed).toBe(true);
        }
    })
);

it.effect("an action queued behind a blocked one ends its wait and is still queued", () =>
    Effect.gen(function* () {
        for (const background of [false, true]) {
            const agreed = yield* run({
                stale: false,
                poll: false,
                serial: false,
                background,
                capture: "end",
                idempotent: false,
                // The first dispatch commits, then crashes: its outcome is unknown and the
                // backend cannot deduplicate, so it blocks the queue. The second action
                // waits behind it.
                operations: [
                    { kind: "read", subset: "whole" },
                    { kind: "crashAction" },
                    { kind: "increment", id: "i0" },
                    { kind: "pass" },
                    { kind: "increment", id: "i1" },
                    { kind: "pass" },
                ],
            });
            expect(agreed).toBe(true);
        }
    })
);

it.effect("a dispatch that never answers times out as an unknown outcome", () =>
    Effect.gen(function* () {
        for (const idempotent of [false, true]) {
            const agreed = yield* run({
                stale: false,
                poll: false,
                serial: false,
                background: true,
                capture: "end",
                idempotent,
                // The dispatch commits, then hangs while another action queues behind it.
                // The timeout blocks it (or retries it, deduplicated), and the queue moves on.
                operations: [
                    { kind: "read", subset: "whole" },
                    { kind: "hangAction" },
                    { kind: "increment", id: "i0" },
                    { kind: "increment", id: "i1" },
                    { kind: "advance", ms: 8_000 },
                    { kind: "advance", ms: 8_000 },
                    { kind: "advance", ms: 8_000 },
                    { kind: "advance", ms: 8_000 },
                    { kind: "read", subset: "whole" },
                ],
            });
            expect(agreed).toBe(true);
        }
    })
);
