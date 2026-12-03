import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runExpoWorker } from "@party-stack/expo-worker/runner";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { makeOntologyServer } from "@party-stack/ontology-server";
import * as MemoryTables from "@party-stack/ontology-storage/memory/tables";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect, Exit, Scope } from "effect";
import { expect, it, vi } from "vite-plus/test";
import { serveOntologyWorker, workerClient, type ExpoWorkerPort } from "./index.js";

const state = vi.hoisted(() => ({ directory: "", events: [] as string[] }));
vi.mock("@party-stack/expo-worker/runner", () => ({ runExpoWorker: vi.fn() }));
vi.mock("../createExpoRuntime.js", () => ({ expoRuntime: vi.fn() }));
vi.mock("../hashStorageName.js", () => ({
    hashStorageName: async (value: string) => createHash("sha256").update(value).digest("hex"),
}));
vi.mock("../internal/sqlite.js", () => ({
    openSqliteClient: (filename: string) =>
        Effect.acquireRelease(
            Effect.sync(() => new DatabaseSync(join(state.directory, filename))),
            (db) =>
                Effect.sync(() => {
                    db.close();
                    state.events.push("closed lease");
                })
        ).pipe(
            Effect.map(
                (db) => (query: TemplateStringsArray) =>
                    Effect.try({ try: () => db.exec(query.join("")), catch: (cause) => cause })
            )
        ),
}));

function ports() {
    const listeners = [new Set<(value: unknown) => void>(), new Set<(value: unknown) => void>()] as const;
    const port = (side: 0 | 1): ExpoWorkerPort => ({
        postMessage(value) {
            queueMicrotask(() => {
                for (const fn of listeners[side === 0 ? 1 : 0]) fn(value);
            });
        },
        subscribe(fn) {
            listeners[side].add(fn);
            return () => {
                listeners[side].delete(fn);
            };
        },
    });
    return { host: port(0), child: port(1) };
}

it("serves RPC only after acquiring the owner, rejects an independent host and releases the owner last", async () => {
    state.directory = mkdtempSync(join(tmpdir(), "expo-owner-"));
    const open = vi.fn(() =>
        Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                    state.events.push("closed server");
                })
            );
            const ir = { types: [], objectTypes: [], linkTypes: [], actionTypes: [], queryFunctionTypes: [] };
            const backend = yield* makeOwnedBackend({
                namespace: "worker-test",
                ir,
                tables: yield* MemoryTables.make(),
                mutators: {},
            });
            return yield* makeOntologyServer({
                routes: { issues: { kind: "owned", backend, ir, dangerouslyAllowInternalAccess: true } },
            });
        })
    );
    serveOntologyWorker({ owner: () => "one", open, runtime: Runtimes.layer(MemoryRuntime.layer) });
    const run = vi.mocked(runExpoWorker).mock.calls[0]![0];
    const first = ports();
    let signalReady!: () => void;
    const ready = new Promise<void>((resolve) => {
        signalReady = resolve;
    });
    const controller = new AbortController();
    const serving = run({}, first.child, controller.signal, signalReady);
    const scope = Effect.runSync(Scope.make());
    try {
        await ready;
        const other = ports();
        const secondReady = vi.fn();
        await expect(run({}, other.child, new AbortController().signal, secondReady)).rejects.toThrow(
            /locked/
        );
        expect(secondReady).not.toHaveBeenCalled();
        expect(open).toHaveBeenCalledTimes(1);
        const close = vi.fn(async () => {
            controller.abort();
            await serving.catch(() => {});
        });
        const spawn = vi.fn(() => ({ port: first.host, ready, close }));
        const client = await Effect.runPromise(Scope.provide(workerClient(spawn), scope));
        const issues = await Effect.runPromise(Scope.provide(client.ontology("issues"), scope));
        expect(issues.ir?.objectTypes).toEqual([]);
        await expect(
            Effect.runPromise(Scope.provide(client.ontology("missing"), scope))
        ).rejects.toBeDefined();
        await Effect.runPromise(Scope.close(scope, Exit.void));
        expect(spawn).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
        expect(state.events.slice(-2)).toEqual(["closed server", "closed lease"]);

        const next = new AbortController();
        await run({}, other.child, next.signal, () => next.abort()).catch(() => {});
        expect(open).toHaveBeenCalledTimes(2);
    } finally {
        controller.abort();
        await serving.catch(() => {});
        await Effect.runPromise(Scope.close(scope, Exit.void));
        rmSync(state.directory, { recursive: true, force: true });
    }
});

it("closes the constructed session when worker readiness fails", async () => {
    const close = vi.fn(async () => {});
    const { host } = ports();
    const opening = Effect.runPromise(
        Effect.scoped(
            workerClient(() => ({
                port: host,
                ready: Promise.reject(new Error("Worker entry failed")),
                close,
            }))
        )
    );
    await expect(opening).rejects.toBeDefined();
    expect(close).toHaveBeenCalledOnce();
});
