import { expect, it, vi } from "vite-plus/test";
import { decodeFrame, encodeFrame } from "./wire.js";
import { ExpoWorker, startExpoWorker } from "./index.js";

const harness = vi.hoisted(() => {
    const listeners = new Set<(event: { id: string; kind: string; payload: string }) => void>();
    const send = (id: string, frame: unknown) => {
        for (const listener of listeners) listener({ id, kind: "frame", payload: JSON.stringify(frame) });
    };
    return {
        listeners,
        send,
        native: { start: vi.fn(async () => {}), post: vi.fn(), stop: vi.fn() },
    };
});
vi.mock("react-native", () => ({
    TurboModuleRegistry: { get: () => harness.native },
    NativeEventEmitter: class {
        addListener(_name: string, listener: (event: { id: string; kind: string; payload: string }) => void) {
            harness.listeners.add(listener);
            return { remove: () => harness.listeners.delete(listener) };
        }
    },
}));

it("shares a single shutdown and drops frames from a previous native generation", async () => {
    harness.native.post.mockImplementation((id: string, payload: string) => {
        const { kind } = decodeFrame(payload) as { kind: string };
        if (kind === "start") harness.send(id, { kind: "ready" });
        if (kind === "shutdown") queueMicrotask(() => harness.send(id, { kind: "closed" }));
    });
    const start = () => startExpoWorker({}, () => ({ inline: "worker" }));
    const first = await start();
    const firstId = harness.native.post.mock.calls[0]![0] as string;
    const closed = first.close();
    expect(first.close()).toBe(closed);
    await closed;
    expect(harness.native.stop).toHaveBeenCalledExactlyOnceWith(firstId);
    const second = await start();
    const receive = vi.fn();
    second.port.subscribe(receive, vi.fn());
    const secondId = harness.native.post.mock.calls.at(-1)![0] as string;
    for (const id of [firstId, secondId]) {
        for (const listener of harness.listeners)
            listener({ id, kind: "frame", payload: encodeFrame({ kind: "data", message: id }) });
    }
    expect(receive).toHaveBeenCalledExactlyOnceWith(secondId);
    await second.close();
    expect(harness.listeners.size).toBe(0);
});

it("exposes a dedicated port immediately and closes a pending startup", async () => {
    const source = Promise.withResolvers<{ inline: string }>();
    const worker = new ExpoWorker(() => source.promise, { name: "issues" });
    const error = vi.fn();
    worker.port.subscribe(vi.fn(), error);
    expect(worker.name).toBe("issues");
    expect(() => worker.port.postMessage("early")).toThrow(/ready/);
    await worker.close();
    await expect(worker.ready).rejects.toThrow("Worker closed");
    expect(error).toHaveBeenCalledOnce();
    const startsBeforeResolution = harness.native.start.mock.calls.length;
    source.resolve({ inline: "worker" });
    // Let the pending createNativeWorker continuation finish after cancellation.
    await source.promise;
    expect(harness.native.start).toHaveBeenCalledTimes(startsBeforeResolution);
    expect(harness.listeners.size).toBe(0);
});
