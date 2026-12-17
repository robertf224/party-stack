import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { MemoryBlobBytesStore } from "./memory/MemoryBlobBytesStore.js";
import { makeNetworkLinks } from "./NetworkConnectivity.js";
import { Runtime } from "./Runtime.js";
import { RuntimePartition } from "./RuntimePartition.js";

test("Runtime assembles acquired services without wrapping bytes or their failures", async () => {
    const failure = new Error("driver failure");
    const driver = new MemoryBlobBytesStore();
    const bytes = { read: () => Effect.fail(failure), write: driver.write, delete: driver.delete };
    const tables = await Effect.runPromise(Memory.make());
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const networkLinks = yield* makeNetworkLinks([]);
                const runtime = yield* Runtime.make({ tables, blobBytes: bytes, networkLinks }).pipe(
                    Effect.provideService(RuntimePartition, { owner: "alice", namespace: "notes" })
                );
                expect(runtime.tables).toBe(tables);
                expect(runtime.networkLinks).toBe(networkLinks);
                expect(runtime.bytes).toBe(bytes);
                expect(runtime.owner).toBe("alice");
                expect(yield* Effect.result(runtime.bytes.read("one"))).toMatchObject({
                    _tag: "Failure",
                    failure,
                });
            })
        )
    );
});
