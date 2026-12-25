import { it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { expect } from "vite-plus/test";
import { failure } from "./deployments.js";
import { guardSocket, socketChannel } from "./egressSocket.js";

class Peer extends EventTarget {
    readyState = 1;
    bufferedAmount = 0;
    closed = 0;
    data(data: unknown) {
        this.dispatchEvent(new MessageEvent("message", { data }));
    }
    send(data: unknown) {
        this.data(data);
    }
    close() {
        this.closed++;
        this.readyState = 3;
    }
    listen(signal = new AbortController().signal) {
        return socketChannel(this as unknown as WebSocket, signal);
    }
}

it.effect(
    "ending the grant interrupts handshakes and pending reads, and releases each native socket once",
    () =>
        Effect.gen(function* () {
            for (const connecting of [true, false]) {
                const peer = new Peer();
                peer.readyState = connecting ? 0 : 1;
                const abort = new AbortController();
                const scope = yield* Scope.make();
                const wait = yield* Effect.forkChild(
                    peer.listen(abort.signal).pipe(
                        Effect.flatMap((client) => client.receive()),
                        Scope.provide(scope)
                    )
                );
                yield* Effect.yieldNow;
                abort.abort();
                expect(yield* Effect.isFailure(Fiber.join(wait))).toBe(true);
                yield* Scope.close(scope, Exit.void);
                expect(peer.closed).toBe(1);
            }
        })
);

it.effect("a revoked caller cannot receive an in-flight response", () =>
    Effect.gen(function* () {
        const peer = new Peer();
        const raw = yield* peer.listen();
        let allowed = true;
        const started = yield* Deferred.make<void>();
        const socket = guardSocket(raw, (work) =>
            Effect.gen(function* () {
                if (!allowed) return yield* failure("Forbidden", "Access ended.");
                yield* Deferred.succeed(started, undefined);
                return yield* work;
            })
        );
        const pending = yield* Effect.forkChild(socket.receive());
        yield* Deferred.await(started);
        allowed = false;
        peer.data("private");
        expect((yield* Effect.flip(Fiber.join(pending))).kind).toBe("Forbidden");
        expect(peer.closed).toBe(1);
        expect(yield* Effect.isFailure(socket.send("again"))).toBe(true);
    })
);

it.effect(
    "an overflowing socket closes without silently skipping frames or surfacing credential material",
    () =>
        Effect.gen(function* () {
            for (const mode of ["count", "bytes", "error"]) {
                const peer = new Peer();
                const socket = yield* peer.listen();
                if (mode === "count") for (let i = 0; i < 65; i++) peer.data("x");
                else if (mode === "bytes") peer.data(new ArrayBuffer(8 * 1024 * 1024 + 1));
                else peer.dispatchEvent(new MessageEvent("error", { data: "private-reason" }));
                expect((yield* Effect.flip(socket.receive())).message).toBe("WebSocket unavailable.");
                expect(peer.closed).toBe(1);
            }
        })
);

it.effect("explicit close, revoked permissions and scope release discard buffered frames", () =>
    Effect.gen(function* () {
        for (const reason of ["close", "permission", "scope"]) {
            const scope = yield* Scope.make();
            const peer = new Peer();
            const raw = yield* peer.listen().pipe(Scope.provide(scope));
            let allowed = true;
            const channel = guardSocket(raw, (work) =>
                allowed ? work : Effect.fail(failure("Forbidden", "Revoked."))
            );
            peer.data("private");
            if (reason === "close") yield* channel.close();
            if (reason === "scope") yield* Scope.close(scope, Exit.void);
            if (reason === "permission") {
                allowed = false;
                expect(yield* Effect.isFailure(channel.receive())).toBe(true);
                allowed = true;
            }
            expect(yield* channel.receive()).toBeNull();
            yield* Scope.close(scope, Exit.void);
            expect(peer.closed).toBe(1);
        }
    })
);

it.effect("a clean close delivers preceding frames exactly once and ends reads", () =>
    Effect.gen(function* () {
        const peer = new Peer();
        const socket = yield* peer.listen();
        peer.data("last");
        peer.dispatchEvent(Object.assign(new Event("close"), { wasClean: true, code: 1000 }));
        expect(yield* socket.receive()).toBe("last");
        expect(yield* socket.receive()).toBeNull();
        expect(yield* socket.receive()).toBeNull();
        expect(yield* Effect.isFailure(socket.send("no"))).toBe(true);
    })
);
