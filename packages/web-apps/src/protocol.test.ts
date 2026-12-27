import { expect, test } from "vite-plus/test";
import { inspect } from "./devtools.js";
import { channel, frameDocument, handshake, path, title } from "./protocol.js";

test("only an opaque sender with both ports and this navigation's exact invitation can start a session", () => {
    const source = {} as Window;
    const fields = {
        source,
        origin: "null",
        data: { type: channel, nonce: "one" },
        ports: [{}, {}],
    };
    const valid = fields as unknown as MessageEvent;
    expect(handshake(valid, source, "one")).toBe(true);
    expect(handshake(valid, null, "one")).toBe(false);
    expect(handshake(valid, {} as Window, "one")).toBe(false);
    expect(handshake(valid, source, "two")).toBe(false);
    for (const change of [
        { origin: "https://site.test" },
        { ports: [{}] },
        { data: null },
        { data: { type: "unrelated", nonce: "one" } },
    ])
        expect(handshake({ ...fields, ...change } as unknown as MessageEvent, source, "one")).toBe(false);
    const html = frameDocument("<script>app()</script>", crypto.randomUUID());
    expect(html.indexOf("default-src 'none'")).toBeLessThan(html.indexOf("app()"));
    expect(() => frameDocument("", '"><img>')).toThrow(/nonce/);
});
test("control messages carry app-relative paths and plain titles", () => {
    for (const value of [
        "https://example.org",
        "//example.org",
        "/\\example.org",
        "/\n/example.org",
        1,
        "x",
        null,
        "/".repeat(7000),
    ])
        expect(path(value)).toBe(false);
    expect(path("/notes/3?param=a#edit")).toBe(true);
    expect(title("A small note")).toBe(true);
    for (const value of ["  ", "x".repeat(161), undefined, 12, "x\r\n"]) expect(title(value)).toBe(false);
});
test("devtools retains only operation counts and stops on disposal", () => {
    const tools = inspect();
    const seen: number[] = [];
    const unsubscribe = tools.subscribe(() => seen.push(tools.getSnapshot().requests));
    tools.phase("connected");
    tools.admit("Query", true);
    tools.phase("ready");
    tools.admit("ReleaseOwner", false);
    unsubscribe();
    tools.phase("closed");
    tools.admit("Describe", true);
    tools.phase("ready");
    expect(seen).toEqual([0, 1, 1, 2]);
    expect(tools.getSnapshot()).toEqual({
        phase: "closed",
        readyMs: expect.any(Number),
        requests: 2,
        denied: 1,
        operations: { Query: 1, ReleaseOwner: 1 },
    });
});
