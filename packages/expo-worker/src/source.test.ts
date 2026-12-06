import { afterEach, expect, it, vi } from "vite-plus/test";
import { expoWorkerSource } from "./index.js";

vi.mock("react-native", () => ({
    NativeModules: {
        SourceCode: { getConstants: () => ({ scriptURL: "http://localhost:8103/apps/mobile/index.bundle" }) },
    },
    Platform: { OS: "ios" },
}));
afterEach(() => vi.unstubAllGlobals());

it("loads the workspace-relative worker from the current dev origin", async () => {
    vi.stubGlobal("__DEV__", true);
    const fetch = vi.fn(async () => new Response("worker code"));
    vi.stubGlobal("fetch", fetch);
    const embedded = vi.fn(() => "release");
    const signal = new AbortController().signal;
    const source = await expoWorkerSource("/apps/mobile/task.worker.bundle", embedded)(signal);
    const url =
        "http://localhost:8103/apps/mobile/task.worker.bundle?platform=ios&dev=true&hot=false&minify=false&resolver.partyStackWorker=1";
    // The worker's signal reaches the download, so closing the worker cancels it.
    expect(fetch).toHaveBeenCalledWith(url, { signal });
    expect(source).toEqual({ inline: "worker code", sourceUrl: url });
    expect(embedded).not.toHaveBeenCalled();
});

it("reads the matching embedded source without contacting Metro in a release", async () => {
    vi.stubGlobal("__DEV__", false);
    vi.stubGlobal("fetch", vi.fn());
    expect(await expoWorkerSource("/task.worker.bundle", () => "embedded")()).toEqual({
        inline: "embedded",
        sourceUrl: "/task.worker.bundle",
    });
    expect(fetch).not.toHaveBeenCalled();
});
