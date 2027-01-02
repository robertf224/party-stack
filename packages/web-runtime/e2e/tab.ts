import { Table, field } from "@party-stack/ontology-storage/tables";
import { byteSource } from "@party-stack/runtime";
import { Runtime, RuntimePartition } from "@party-stack/runtime";
import { Effect, Layer, ManagedRuntime, Stream } from "effect";
import { layer } from "../src/WebRuntime.js";

interface Item {
    id: string;
    title: string;
    score: number;
}
const namespace = new URL(location.href).searchParams.get("scope")!;
const app = ManagedRuntime.make(
    layer().pipe(Layer.provide(Layer.succeed(RuntimePartition)({ owner: "browser-test", namespace })))
);
const service = await app.runPromise(Runtime);
const table = Table.make<Item>({ name: "items", keyField: "id" });
const tables = service.tables;
Object.assign(window, {
    persistenceTest: {
        streamRecording: async (fail = false) => {
            const chunks = function* () {
                for (let part = 0; part < 160; part++) yield new Uint8Array(64 * 1024).fill(part);
            };
            const source = Stream.fromIterable(chunks(), { chunkSize: 1 });
            const result = await app.runPromise(
                Effect.result(
                    service.bytes.write(fail ? "interrupted-recording" : "recording", {
                        type: "audio/webm",
                        stream: fail
                            ? Stream.concat(source, Stream.fail(new Error("Recording interrupted")))
                            : source,
                    })
                )
            );
            return result._tag;
        },
        recordingSize: async (fail = false) => {
            const input = await app.runPromise(
                service.bytes.read(fail ? "interrupted-recording" : "recording")
            );
            return input
                ? await app.runPromise(
                      Stream.runFold(
                          byteSource(input).stream,
                          () => 0,
                          (size, part) => size + part.length
                      )
                  )
                : undefined;
        },
        durable: async () => {
            return { keys: (await app.runPromise(tables.query(table))).map((row) => row.key) };
        },
        rows: async () =>
            (await app.runPromise(tables.query(table, { orderBy: [{ field: field("score") }] }))).map(
                (row) => row.value
            ),
        insert: (item: Item) => app.runPromise(tables.put(table, item.id, item)),
        update: (id: string, title: string) =>
            app.runPromise(
                tables.withTransaction(
                    Effect.gen(function* () {
                        const item = yield* tables.get(table, id);
                        if (!item) throw Error("Missing row " + id);
                        yield* tables.put(table, id, { ...item, title });
                    })
                )
            ),
        remove: (id: string) => app.runPromise(tables.delete(table, id)),
        cleanup: async () => {
            await app.dispose();
        },
    },
});
