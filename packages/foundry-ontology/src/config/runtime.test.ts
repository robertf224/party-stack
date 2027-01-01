import { egress } from "@party-stack/ontology-spec";
import { Effect, Stream } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { invoke, stream } from "./runtime.js";

const src = { origin: "https://weather.example", rid: "ri.source" };
const grants = { feed: { rid: src.rid, ...egress(src.origin, { pathPrefix: "/v1" }) } };
function sources(url = src.origin) {
    const send = vi.fn<typeof globalThis.fetch>(
        async () =>
            new Response("fine", {
                headers: {
                    "content-type": "text/plain",
                    "set-cookie": "hidden",
                    "x-private": "secret",
                },
            })
    );
    const module = {
        getSource: vi.fn(async ({ rid }: { rid: string }) => ({ rid })),
        getHttpsConnection: () => ({ url }),
        getFetch: vi.fn(async () => send),
    };
    return { module, send };
}

test("a grant is invocation-local, bound to the approved source and has no ambient network access", async () => {
    const { module, send } = sources();
    const out = await invoke(
        async (_, { ontology, env, user, session, parentObject }) => {
            expect(user).toBeUndefined();
            expect(parentObject).toBeNull();
            expect(session).toEqual({});
            expect("context" in ontology).toBe(false);
            await expect(ontology.egress.open({ ...env.feed })).rejects.toThrow("approved HTTPS source");
            const client = await ontology.egress.open(env.feed!);
            for (const path of ["/v10", "/v1/../private", "//offsite.example", "/v1/%2Fattack"]) {
                await expect(client.fetch(path)).rejects.toThrow("approved HTTPS source");
            }
            await expect(client.fetch("/v1", { method: "POST" })).rejects.toThrow("approved HTTPS source");
            await expect(client.fetch("/v1", { headers: { authorization: "value" } })).rejects.toThrow(
                "approved HTTPS source"
            );
            expect(module.getSource).not.toHaveBeenCalled();
            const response = await client.fetch("/v1/sky?q=city");
            expect(response.headers.get("content-type")).toBe("text/plain");
            expect(response.headers.get("set-cookie")).toBe(null);
            expect(response.headers.get("x-private")).toBe(null);
            return client;
        },
        {},
        grants,
        module
    );
    expect(module.getSource).toHaveBeenCalledExactlyOnceWith({ rid: src.rid });
    expect(send).toHaveBeenCalledExactlyOnceWith(
        src.origin + "/v1/sky?q=city",
        expect.objectContaining({ method: "GET", redirect: "manual" })
    );
    const leaked = out as { fetch: (path: string) => Promise<Response> };
    await expect(leaked.fetch("/v1")).rejects.toThrow("approved HTTPS source");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]!.signal!.aborted).toBe(true);
});

test("deny changed sources, redirects and private SDK errors", async () => {
    const run = (api: ReturnType<typeof sources>["module"]) =>
        invoke(
            async (_, { ontology, env }) => {
                const client = await ontology.egress.open(env.feed!);
                return client.fetch("/v1/sky");
            },
            {},
            grants,
            api
        );
    const wrong = sources("https://other.example");
    await expect(run(wrong.module)).rejects.toThrow("approved HTTPS source");
    expect(wrong.module.getFetch).not.toHaveBeenCalled();
    const { module, send } = sources();
    send.mockResolvedValueOnce(Response.redirect("https://other.example")).mockRejectedValueOnce(
        new Error("private")
    );
    await expect(run(module)).rejects.toThrow("approved HTTPS source");
    await expect(run(module)).rejects.toThrow("approved HTTPS source");
    expect(send).toHaveBeenCalledTimes(2);
});

test("the bridge owns the Effect and Stream scopes, including early consumer cancellation", async () => {
    const { module, send } = sources();
    const closed = vi.fn();
    const value = await invoke(
        (_, { env, ontology }) =>
            Effect.gen(function* () {
                const client = yield* ontology.effect.egress.open(env.feed!);
                const request = yield* client.fetch("/v1");
                return yield* Effect.promise(() => request.text());
            }),
        {},
        grants,
        module
    );
    expect(value).toBe("fine");
    expect(send.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    const tokens = stream(
        () => Stream.make("first", "second").pipe(Stream.ensuring(Effect.sync(closed))),
        {},
        {}
    );
    expect((await tokens.next()).value).toBe("first");
    await tokens.return();
    expect(closed).toHaveBeenCalledOnce();
    await expect(invoke(() => Stream.make("bad"), {}, {})).rejects.toThrow("single function result");
    await expect(stream(() => ["not streaming"], {}, {}).next()).rejects.toThrow("streaming function result");
});
