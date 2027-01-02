import "fake-indexeddb/auto";
import * as IndexedDb from "@effect/platform-browser/IndexedDb";
import { Effect } from "effect";
import { test } from "vitest";
import { checkRequestLifetime, requestPlatform } from "./contracts/requests.js";

test(`request batching preserves ordering and rollback`, async () => {
    await Effect.runPromise(
        checkRequestLifetime().pipe(Effect.provideService(IndexedDb.IndexedDb, requestPlatform()))
    );
}, 30_000);
