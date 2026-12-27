// TypeScript discovery lowers both AsyncIterable<T> and T[] to a list. Foundry
// returns the version's documentation on QueryTypeV2, including on list calls.
// A declaration belongs to that version, never to an inferred network batch size.
const marker = "@partyStack stream";

export function functionDocumentation(description: string | undefined, streamed: boolean) {
    const text = description?.trimEnd();
    if (declaredStream(text) !== false) throw new TypeError(`Reserved function documentation tag: ${marker}`);
    return streamed ? (text ? text + "\n\n" + marker : marker) : description;
}

/** The returned text excludes the terminal declaration. An empty string
 * distinguishes a declaration without prose from a missing declaration. */
export function declaredStream(description: string | undefined): string | false {
    const text = description?.trimEnd();
    if (text === marker) return "";
    return text?.endsWith("\n" + marker) ? text.slice(0, -marker.length).trimEnd() : false;
}
