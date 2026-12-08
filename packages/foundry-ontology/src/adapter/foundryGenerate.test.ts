import { o, type OntologyIR } from "@party-stack/ontology";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { getFoundryModels } from "../meta/loadModels.js";
import { makeFoundryGenerate } from "./foundryGenerate.js";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { BackendError } from "@party-stack/ontology-backend";
import type { GenerateRequest } from "@party-stack/ontology-spec/models";

const functions = vi.hoisted(() => ({ execute: vi.fn(), get: vi.fn() }));
vi.mock("@osdk/foundry.functions", () => ({ Queries: functions }));

beforeEach(() => vi.clearAllMocks());

const model = "com.example.models.reader";
const ir: OntologyIR = {
    types: [],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    models: [{ name: model, displayName: "reader", inputMediaTypes: ["image/png", "image/bmp"] }],
};
const client = { ontologyRid: "ontology", fetch: vi.fn() } as unknown as OntologyClient;
const generate = makeFoundryGenerate({
    ir,
    call: (run, onError) =>
        Effect.tryPromise({ try: (signal) => run(client, signal), catch: onError }) as Effect.Effect<
            never,
            BackendError
        >,
});
const page = { id: "page", type: "image/png" };
const png = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
const scan: GenerateRequest = {
    model,
    instructions: "Read the form.",
    messages: [
        {
            role: "user",
            content: [
                { kind: "attachment", attachment: page },
                { kind: "text", text: "Fill it." },
            ],
        },
    ],
    output: o.struct({
        fields: [{ name: "pain", displayName: "Pain", type: o.optional({ type: o.integer({}) }) }],
    }),
};

describe("makeFoundryGenerate", () => {
    it("sends images to the model's vision function, with the output type in the system message", async () => {
        functions.execute.mockResolvedValue({
            value: { completion: '{"pain":3}', tokenUsage: { promptTokens: 10, completionTokens: 2 } },
        });
        const result = await Effect.runPromise(generate(scan, [{ attachment: page, blob: png }]));
        expect(result).toEqual({ output: '{"pain":3}', usage: { inputTokens: 10, outputTokens: 2 } });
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
        const result = await Effect.runPromise(
            generate(
                {
                    model,
                    messages: [
                        { role: "user", content: [{ kind: "text", text: "Hi" }] },
                        { role: "assistant", content: [{ kind: "text", text: "Hello." }] },
                        { role: "user", content: [{ kind: "text", text: "Again" }] },
                    ],
                },
                []
            )
        );
        expect(result).toEqual({ output: "Hello." });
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
        expect(await Effect.runPromise(generate(scan, [{ attachment: page, blob: png }]))).toEqual({
            output: "ok",
        });
        expect(functions.execute).toHaveBeenCalledTimes(2);

        functions.execute.mockReset().mockRejectedValue({ statusCode: 413 });
        const error = await Effect.runPromise(Effect.flip(generate(scan, [{ attachment: page, blob: png }])));
        expect(error).toMatchObject({ kind: "InvalidRequest", retryable: false });
        expect(functions.execute).toHaveBeenCalledTimes(1);
    });

    it("refuses an image type Foundry can't take before sending", async () => {
        const bmp = { id: "page", type: "image/bmp" };
        const error = await Effect.runPromise(
            Effect.flip(
                generate(
                    {
                        model,
                        messages: [{ role: "user", content: [{ kind: "attachment", attachment: bmp }] }],
                    },
                    [{ attachment: bmp, blob: new Blob([new Uint8Array([1])], { type: "image/bmp" }) }]
                )
            )
        );
        expect(error).toMatchObject({ kind: "InvalidRequest" });
        expect(functions.execute).not.toHaveBeenCalled();
    });

    it("fails when Foundry returns no completion", async () => {
        functions.execute.mockResolvedValue({ value: { other: true } });
        expect(
            await Effect.runPromise(Effect.flip(generate(scan, [{ attachment: page, blob: png }])))
        ).toMatchObject({ kind: "InvalidResponse" });
    });
});

describe("getFoundryModels", () => {
    it("finds models by their chat function, and takes images when the vision function exists", async () => {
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
        expect(await getFoundryModels({ client }, ["a", "b", "c", "a"])).toEqual([
            {
                id: "a",
                name: "a",
                displayName: "a",
                inputMediaTypes: ["image/jpeg", "image/png", "image/webp"],
            },
            { id: "b", name: "b", displayName: "b", inputMediaTypes: [] },
        ]);
    });

    it("fails on errors other than a missing function", async () => {
        functions.get.mockRejectedValue({ statusCode: 500 });
        await expect(getFoundryModels({ client }, ["a"])).rejects.toEqual({ statusCode: 500 });
    });
});
