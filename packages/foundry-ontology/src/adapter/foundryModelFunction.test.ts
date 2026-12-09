import { o, type OntologyIR } from "@party-stack/ontology";
import { modelFunction } from "@party-stack/ontology-spec/models";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { getFoundryModels } from "../meta/loadModels.js";
import { makeFoundryModelCall } from "./foundryModelFunction.js";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { BackendError } from "@party-stack/ontology-backend";

const functions = vi.hoisted(() => ({ execute: vi.fn(), get: vi.fn() }));
vi.mock("@osdk/foundry.functions", () => ({ Queries: functions }));

beforeEach(() => vi.clearAllMocks());

const model = "com.example.models.reader";
const ir: OntologyIR = {
    types: [],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    functions: [
        modelFunction({ name: model, displayName: "reader", inputMediaTypes: ["image/png", "image/bmp"] }),
    ],
};
const client = { ontologyRid: "ontology", fetch: vi.fn() } as unknown as OntologyClient;
const call = makeFoundryModelCall({
    ir,
    call: (run, onError) =>
        Effect.tryPromise({ try: (signal) => run(client, signal), catch: onError }) as Effect.Effect<
            never,
            BackendError
        >,
});
const page = { id: "page", type: "image/png" };
const png = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
const uploads = [{ attachment: page, blob: png }];
const scan = {
    instructions: "Read the form.",
    messages: [
        {
            role: "user",
            content: [
                { kind: "attachment", value: page },
                { kind: "text", value: "Fill it." },
            ],
        },
    ],
    output: o.struct({
        fields: [{ name: "pain", displayName: "Pain", type: o.optional({ type: o.integer({}) }) }],
    }),
};

describe("makeFoundryModelCall", () => {
    it("sends images to the model's vision function, with the output type in the system message", async () => {
        functions.execute.mockResolvedValue({
            value: { completion: '{"pain":3}', tokenUsage: { promptTokens: 10, completionTokens: 2 } },
        });
        expect(await Effect.runPromise(call(model, scan, uploads))).toBe('{"pain":3}');
        const [, apiName, body, params] = functions.execute.mock.calls[0]!;
        expect(apiName).toBe(`${model}.CreateChatVisionCompletion`);
        expect(params).toEqual({ preview: true });
        const [system, user] = body.parameters.messages;
        expect(system.role).toBe("SYSTEM");
        expect(system.content[0].text).toContain("Read the form.");
        expect(system.content[0].text).toContain(
            '{"type":"object","properties":{"pain":{"type":"integer","title":"Pain"}},"required":[],"additionalProperties":false}'
        );
        expect(user).toEqual({
            role: "USER",
            content: [
                { type: "genericMedia", genericMedia: { mimeType: "IMAGE_PNG", content: "AQID" } },
                { type: "text", text: "Fill it." },
            ],
        });
    });

    it("sends text to the chat function", async () => {
        functions.execute.mockResolvedValue({ value: "Hello." });
        const messages = [
            { role: "user", content: [{ kind: "text", value: "Hi" }] },
            { role: "assistant", content: [{ kind: "text", value: "Hello." }] },
            { role: "user", content: [{ kind: "text", value: "Again" }] },
        ];
        expect(await Effect.runPromise(call(model, { messages }, []))).toBe("Hello.");
        const [, apiName, body] = functions.execute.mock.calls[0]!;
        expect(apiName).toBe(`${model}.CreateChatCompletion`);
        expect(body.parameters.messages).toEqual([
            { role: "user", content: "Hi" },
            { role: "assistant", content: "Hello." },
            { role: "user", content: "Again" },
        ]);
    });

    it("retries rate limits, and fails a request that is too large without retrying", async () => {
        functions.execute.mockRejectedValueOnce({ statusCode: 429 }).mockResolvedValueOnce({ value: "ok" });
        expect(await Effect.runPromise(call(model, scan, uploads))).toBe("ok");
        expect(functions.execute).toHaveBeenCalledTimes(2);

        functions.execute.mockReset().mockRejectedValue({ statusCode: 413 });
        expect(await Effect.runPromise(Effect.flip(call(model, scan, uploads)))).toMatchObject({
            kind: "InvalidRequest",
            retryable: false,
        });
        expect(functions.execute).toHaveBeenCalledTimes(1);
    });

    it("refuses an image Foundry can't take, or one sent without its bytes, before sending", async () => {
        const bmp = { id: "page", type: "image/bmp" };
        const messages = [{ role: "user", content: [{ kind: "attachment", value: bmp }] }];
        expect(
            await Effect.runPromise(
                Effect.flip(
                    call(model, { messages }, [
                        { attachment: bmp, blob: new Blob([new Uint8Array([1])], { type: "image/bmp" }) },
                    ])
                )
            )
        ).toMatchObject({ kind: "InvalidRequest" });
        expect(await Effect.runPromise(Effect.flip(call(model, scan, [])))).toMatchObject({
            kind: "InvalidRequest",
        });
        expect(functions.execute).not.toHaveBeenCalled();
    });

    it("fails when Foundry returns no completion", async () => {
        functions.execute.mockResolvedValue({ value: { other: true } });
        expect(await Effect.runPromise(Effect.flip(call(model, scan, uploads)))).toMatchObject({
            kind: "InvalidResponse",
        });
    });
});

describe("getFoundryModels", () => {
    it("finds models by their chat function as model functions, taking images when the vision function exists", async () => {
        const existing = new Set([
            "a.CreateChatCompletion",
            "a.CreateChatVisionCompletion",
            "b.CreateChatCompletion",
        ]);
        functions.get.mockImplementation((_client: unknown, apiName: string) =>
            existing.has(apiName)
                ? Promise.resolve({ apiName })
                : Promise.reject({ errorName: "QueryNotFound", statusCode: 404 })
        );
        const found = await getFoundryModels({ client }, ["a", "b", "c", "a"]);
        expect(found.map((fn) => [fn.id, fn.name, fn.contract, fn.returnTypeArgument])).toEqual([
            ["a", "a", "model", "output"],
            ["b", "b", "model", "output"],
        ]);
        const types = (name: string) =>
            JSON.stringify(
                found.find((fn) => fn.name === name)!.parameters.find((p) => p.name === "messages")
            );
        expect(types("a")).toContain("image/webp");
        expect(types("b")).not.toContain("attachment");
    });

    it("fails on errors other than a missing function", async () => {
        functions.get.mockRejectedValue({ statusCode: 500 });
        await expect(getFoundryModels({ client }, ["a"])).rejects.toEqual({ statusCode: 500 });
    });
});
