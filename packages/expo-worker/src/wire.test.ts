import { expect, it } from "vite-plus/test";
import { decodeFrame, encodeFrame } from "./wire.js";

it("round-trips attachment bytes, buffers, and ordinary objects using the wire tag", () => {
    const frame = [
        new Uint8Array([0, 255]),
        Uint8Array.of(1, 2).buffer,
        { $ownedWorker: ["bytes", "AQI="], nested: { $ownedWorker: null } },
    ];
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
});
