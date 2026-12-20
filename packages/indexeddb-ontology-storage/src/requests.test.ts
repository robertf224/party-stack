import "fake-indexeddb/auto";
import * as IndexedDb from "@effect/platform-browser/IndexedDb";
import { Effect } from "effect";
import { test } from "vitest";
import { checkRequestLifetime, requestPlatform } from "./contracts/requests.js";

for (const layout of ["entries", "multiEntry"] as const)
    test(`request batching preserves ordering and rollback (${layout})`, async () => {
        await Effect.runPromise(
            checkRequestLifetime(layout).pipe(Effect.provideService(IndexedDb.IndexedDb, requestPlatform()))
        );
    }, 30_000);
