// Small deterministic, non-musical field sound fixtures. A real attachment
// (not a URL) lets the example exercise download, offline reads and eviction.
export function ambience(track: number, seconds = 24) {
    const rate = 12000;
    const samples = seconds * rate;
    const data = new ArrayBuffer(44 + samples * 2);
    const header = new DataView(data);
    const text = (offset: number, value: string) =>
        new Uint8Array(data, offset, value.length).set(new TextEncoder().encode(value));
    text(0, "RIFF");
    header.setUint32(4, data.byteLength - 8, true);
    text(8, "WAVEfmt ");
    header.setUint32(16, 16, true);
    header.setUint16(20, 1, true);
    header.setUint16(22, 1, true);
    header.setUint32(24, rate, true);
    header.setUint32(28, rate * 2, true);
    header.setUint16(32, 2, true);
    header.setUint16(34, 16, true);
    text(36, "data");
    header.setUint32(40, samples * 2, true);
    let seed = track + 12;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
    let low = 0,
        wind = 0,
        patter = 0;
    for (let i = 0; i < samples; i++) {
        const t = i / rate;
        const white = random() * 2 - 1;
        low += 0.14 * (white - low);
        wind += 0.02 * (low - wind);
        if (random() < 0.004) patter = random();
        patter *= 0.993;
        const value =
            track === 0
                ? (low + wind * 2) * (0.42 + 0.25 * Math.sin(t * 1.36) + 0.1 * Math.sin(t * 3))
                : track === 1
                  ? white * (0.074 + patter * 0.18) + low * 0.3
                  : wind * (1.55 + 0.73 * Math.sin(t * 1.63)) + white * patter * 0.09;
        header.setInt16(44 + i * 2, Math.tanh(value) * 18000 * Math.min(1, t * 4, (seconds - t) * 4), true);
    }
    return new Blob([data], { type: "audio/wav" });
}
