import { storageError } from "@party-stack/ontology-storage/driver";
import { Effect } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { Directory, File, Paths } from "expo-file-system";

function databaseDirectory(filename: string) {
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.db$/.test(filename)) {
        throw new Error("Expected a SQLite .db filename in the replica directory.");
    }
    return new Directory(Paths.document, "SQLite");
}

/** Opens a scoped connection beside the existing Expo replica files. */
export const openSqlite = Effect.fn("ExpoRuntime.openSqliteClient")(function* (filename: string) {
    const location = yield* Effect.try({
        try: () => {
            const directory = databaseDirectory(filename);
            directory.create({ intermediates: true, idempotent: true });
            if (!directory.uri.startsWith("file:///")) throw new Error("Expected a local SQLite directory.");
            return decodeURIComponent(directory.uri.slice("file://".length));
        },
        catch: (cause) => storageError("sql", "open", cause),
    });
    const driver = yield* Effect.tryPromise({
        try: () => import("@effect/sql-sqlite-react-native/SqliteClient"),
        catch: (cause) => storageError("sql", "open", cause),
    });
    const client = yield* driver.make({ filename, location }).pipe(
        Effect.provide(Reactivity.layer),
        Effect.catchDefect((cause) => Effect.fail(storageError("sql", "open", cause)))
    );
    return { client, withAsyncPageRead: driver.withAsyncQuery };
});

export const openSqliteClient = (filename: string) =>
    openSqlite(filename).pipe(Effect.map(({ client }) => client));

/** The partition owner closes its connection before destroying the database. */
export function deleteSqliteDatabase(filename: string) {
    const directory = databaseDirectory(filename);
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        const file = new File(directory, filename + suffix);
        if (file.exists) file.delete();
    }
}
