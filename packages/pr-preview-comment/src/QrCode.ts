import { encode } from "uqr";

/**
 * A QR code for `text`, drawn with half-block characters, two rows of modules per line. Light modules are
 * the drawn ones: on GitHub's dark theme that reads as a normal code, and on its light theme as an
 * inverted one, which phone cameras also read. Drawing dark modules instead fails on both themes, because
 * the gaps between lines cut through them. Undefined when no QR code can hold `text`.
 */
export const textQrCode = (text: string): string | undefined => {
    let data: Array<Array<boolean>>;
    try {
        data = encode(text, { ecc: "L", border: 2 }).data;
    } catch {
        // Too long for any QR code, or not text a QR code can hold.
        return undefined;
    }
    const light = (row: number, column: number) => !(data[row]?.[column] ?? false);
    const lines: Array<string> = [];
    for (let row = 0; row < data.length; row += 2) {
        let line = "";
        for (let column = 0; column < data.length; column++) {
            const top = light(row, column);
            // An odd size leaves the last line's bottom half outside the code, which is light.
            const bottom = row + 1 >= data.length || light(row + 1, column);
            line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
        }
        lines.push(line);
    }
    return lines.join("\n");
};

/** Which modules of a text QR code are dark, row by row, to check it against the code it draws. */
export const readTextQrCode = (code: string): Array<Array<boolean>> =>
    code.split("\n").flatMap((line) => {
        const top = Array.from(line, (cell) => cell !== "█" && cell !== "▀");
        const bottom = Array.from(line, (cell) => cell !== "█" && cell !== "▄");
        return [top, bottom];
    });
