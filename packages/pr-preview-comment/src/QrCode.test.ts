import { describe, expect, it } from "@effect/vitest";
import { encode } from "uqr";
import { readTextQrCode, textQrCode } from "./QrCode.js";

describe("textQrCode", () => {
    it.each([
        "https://example.com",
        "https://pr-12-app-preview.example.workers.dev",
        "https://preview.example.com/.system/preview?previewVersion=2026.20261208.0-pr716.3",
    ])("draws exactly the code for %s", (text) => {
        const { data } = encode(text, { ecc: "L", border: 2 });
        // An odd size leaves one extra light row at the bottom of the last line.
        const drawn = readTextQrCode(textQrCode(text) ?? "").slice(0, data.length);
        expect(drawn).toEqual(data.map((row) => row.map(Boolean)));
    });

    it("draws light modules, so the quiet zone is solid blocks", () => {
        const [first] = (textQrCode("https://example.com") ?? "").split("\n");
        expect(first).toMatch(/^█+$/);
    });

    it("draws nothing for text no QR code can hold", () => {
        expect(textQrCode("x".repeat(3000))).toBeUndefined();
    });
});
