import { BackendError } from "@party-stack/ontology-backend";
import { Effect } from "effect";

type SegmentParameter<Segment extends string> = Segment extends `:${infer Name}` | `*${infer Name}`
    ? Name
    : never;
type RouteParameter<Path extends string> = Path extends `${infer Head}/${infer Tail}`
    ? SegmentParameter<Head> | RouteParameter<Tail>
    : SegmentParameter<Path>;
export type AddressParams<Path extends string> = string extends Path
    ? Readonly<Record<string, string>>
    : Readonly<{ [Name in RouteParameter<Path>]: string }>;

export const normalizePath = (path: string) => path.replace(/^\/+|\/+$/g, "");
const segmentKey = (segment: string) => encodeURIComponent(decodeURIComponent(segment));
const compileRoutes = <A>(routes: Readonly<Record<string, A>>) => {
    const exact = new Map<string, { factory: A; pattern: string }>();
    const patterns: {
        regex: RegExp;
        names: string[];
        factory: A;
        pattern: string;
        score: number;
        wildcard: boolean;
    }[] = [];
    const shapes = new Set<string>();
    for (const [raw, factory] of Object.entries(routes)) {
        const pattern = normalizePath(raw)
            .split("/")
            .map((segment) =>
                segment.startsWith(":") || segment.startsWith("*") ? segment : segmentKey(segment)
            )
            .join("/");
        const names: string[] = [];
        const segments = pattern.split("/");
        const regex = segments
            .map((segment, index) => {
                if (segment.startsWith(":") || segment.startsWith("*")) {
                    const name = segment.slice(1);
                    if (
                        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
                        names.includes(name) ||
                        (segment.startsWith("*") && index !== segments.length - 1)
                    )
                        throw new TypeError("Invalid ontology route parameter.");
                    names.push(name);
                    return segment.startsWith("*") ? "(.+)" : "([^/]+)";
                }
                return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            })
            .join("/");
        if (!names.length) {
            if (exact.has(pattern)) throw new TypeError("Duplicate ontology route.");
            exact.set(pattern, { factory, pattern });
        } else {
            if (shapes.has(regex)) throw new TypeError("Ambiguous ontology routes.");
            shapes.add(regex);
            patterns.push({
                regex: new RegExp(`^${regex}$`),
                names,
                factory,
                pattern,
                wildcard: segments.at(-1)!.startsWith("*"),
                score: segments.filter((part) => !part.startsWith(":") && !part.startsWith("*")).length,
            });
        }
    }
    patterns.sort(
        (a, b) =>
            b.score - a.score || Number(a.wildcard) - Number(b.wildcard) || b.names.length - a.names.length
    );
    return { exact, patterns };
};

/** A pure address table shared by headless partition lookups and transports.
 * Match segments before decoding and canonicalize once for persistent owner keys. */
export const makeAddressMatcher = Effect.fn("Host.addresses")(function* <A>(
    input: Readonly<Record<string, A>>
) {
    const compiled = yield* Effect.try({
        try: () => compileRoutes(input),
        catch: (cause) =>
            new BackendError({
                operation: "address.configure",
                kind: "InvalidConfiguration",
                retryable: false,
                message: "Invalid ontology routes.",
                cause,
            }),
    });
    const matched = (target: string) =>
        Effect.try({
            try: () => {
                if (!compiled.exact.size && !compiled.patterns.length) return undefined;
                // Canonicalize each segment first. An encoded slash stays inside
                // one identifier. An encoded letter cannot shadow a literal route.
                const path = normalizePath(target).split("/").map(segmentKey).join("/");
                const staticRoute = compiled.exact.get(path);
                if (staticRoute)
                    return { key: path, factory: staticRoute.factory, params: {} as Record<string, string> };
                for (const route of compiled.patterns) {
                    const match = route.regex.exec(path);
                    if (!match) continue;
                    const params = Object.fromEntries(
                        route.names.map((key, index) => [key, decodeURIComponent(match[index + 1]!)])
                    );
                    // Older wildcard addresses folded slashes into one encoded
                    // segment. Keep that key only if reopening it selects the same route.
                    let key = path;
                    if (route.wildcard) {
                        const last = match.at(-1)!;
                        const folded = path.slice(0, -last.length) + segmentKey(last);
                        if (
                            !compiled.exact.has(folded) &&
                            compiled.patterns.find((p) => p.regex.test(folded)) === route
                        )
                            key = folded;
                    }
                    return { key, factory: route.factory, params };
                }
            },
            catch: (cause) =>
                new BackendError({
                    operation: "ontology.route",
                    kind: "InvalidRequest",
                    retryable: false,
                    message: "Invalid ontology address.",
                    cause,
                }),
        });

    return matched;
});
