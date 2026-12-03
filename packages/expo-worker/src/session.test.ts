import { describe, expect, it, vi } from "vite-plus/test";
import { makeChannel, type Frame } from "./channel.js";
import { runExpoWorker } from "./runner.js";
import { openWorker } from "./session.js";

function pair() {
    const host = {
        onmessage: null as ((event: { data: Frame }) => void) | null,
        onmessageerror: null,
        onerror: null as ((event: { message?: string }) => void) | null,
        postMessage: (frame: Frame) => queueMicrotask(() => child.onmessage?.({ data: frame })),
        terminate: vi.fn(),
    };
    const child = {
        onmessage: null as typeof host.onmessage,
        postMessage: (frame: Frame) => queueMicrotask(() => host.onmessage?.({ data: frame })),
    };
    return { host, child };
}

describe("worker session", () => {
    it("uses an existing global message port supplied by a custom host", async () => {
        const send = vi.fn();
        vi.stubGlobal("postMessage", send);
        vi.stubGlobal("onmessage", null);
        try {
            runExpoWorker(async (_config, _port, _signal, ready) => ready());
            const scope = globalThis as unknown as NonNullable<Parameters<typeof runExpoWorker>[1]>;
            scope.onmessage?.({ data: { kind: "start", configuration: {} } });
            await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ kind: "closed" }));
            expect(send).toHaveBeenCalledWith({ kind: "ready" });
        } finally {
            vi.unstubAllGlobals();
        }
    });
    it("delivers early binary messages and closes once after child cleanup", async () => {
        const { host, child } = pair();
        const released = vi.fn();
        runExpoWorker(async (_config, port, signal, ready) => {
            ready();
            port.postMessage(new Uint8Array([3]));
            await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
            released();
        }, child);
        const session = await openWorker({ create: () => host, configuration: {} });
        const receive = vi.fn();
        expect(session.port).toBe(session.endpoint);
        session.port.subscribe(receive, () => {});
        expect(receive).toHaveBeenCalledWith(new Uint8Array([3]));
        await Promise.all([session.close(), session.close()]);
        expect(released).toHaveBeenCalledOnce();
        expect(host.terminate).toHaveBeenCalledOnce();
    });
    it("terminates a child whose bundle finishes loading after the deadline", async () => {
        const { host } = pair();
        const deferred = Promise.withResolvers<typeof host>();
        await expect(
            openWorker({ configuration: null, create: () => deferred.promise, startupTimeoutMs: 5 })
        ).rejects.toThrow("startup timed out");
        deferred.resolve(host);
        await Promise.resolve();
        expect(host.terminate).toHaveBeenCalledOnce();
    });
    it("rejects startup when resource acquisition fails before readiness", async () => {
        const { host, child } = pair();
        runExpoWorker(async () => {
            throw new Error("Replica writer is busy");
        }, child);
        await expect(openWorker({ configuration: null, create: () => host })).rejects.toThrow(
            "Replica writer is busy"
        );
        expect(host.terminate).toHaveBeenCalledOnce();
    });
    it("delivers a native runtime failure to current and future subscribers", async () => {
        const { host, child } = pair();
        child.onmessage = () => child.postMessage({ kind: "ready" });
        const session = await openWorker({ configuration: null, create: () => host });
        const errors = vi.fn();
        session.endpoint.subscribe(vi.fn(), errors);
        host.onerror?.({ message: "Runtime invalidated" });
        await session.closed;
        session.endpoint.subscribe(vi.fn(), errors);
        expect(errors).toHaveBeenCalledTimes(2);
        expect(() => session.endpoint.postMessage("late")).toThrow("Runtime invalidated");
        await session.close();
        expect(host.terminate).toHaveBeenCalledOnce();
    });
    it("propagates runtime errors to late subscribers and forces a stalled shutdown", async () => {
        const { host, child } = pair();
        child.onmessage = ({ data }) => {
            if (data.kind === "start") child.postMessage({ kind: "ready" });
        };
        const session = await openWorker({ configuration: null, create: () => host, shutdownTimeoutMs: 5 });
        await expect(session.close()).rejects.toThrow("shutdown timed out");
        const failure = vi.fn();
        session.endpoint.subscribe(() => {}, failure);
        expect(failure).toHaveBeenCalledOnce();
        expect(host.terminate).toHaveBeenCalledOnce();
    });
    it("bounds messages and binary bytes while waiting for subscription", () => {
        const channel = makeChannel(() => {});
        for (let i = 0; i < 64; i++) channel.receive(i);
        expect(() => channel.receive(65)).toThrow("buffer is full");
        expect(() => makeChannel(() => {}).receive(new Uint8Array(1024 * 1024 + 1))).toThrow(
            "buffer is full"
        );
    });
    it("retains unmatched frames in order and accounts for them until their subscriber attaches", () => {
        const channel = makeChannel<unknown, string>(() => {});
        channel.receive("control:1");
        channel.receive("ontology:1");
        const ontology = vi.fn();
        channel.port.subscribe(ontology, vi.fn(), (frame) => frame.startsWith("ontology"));
        channel.receive("control:2");
        channel.receive("ontology:2");
        expect(ontology.mock.calls.flat()).toEqual(["ontology:1", "ontology:2"]);
        for (let i = 2; i < 64; i++) channel.receive("control:queued");
        expect(() => channel.receive("control:overflow")).toThrow("buffer is full");
        const control = vi.fn();
        channel.port.subscribe(control, vi.fn(), (frame) => frame.startsWith("control"));
        expect(control).toHaveBeenCalledTimes(64);
        expect(control.mock.calls.slice(0, 2).flat()).toEqual(["control:1", "control:2"]);
        channel.receive("other");
    });
});
