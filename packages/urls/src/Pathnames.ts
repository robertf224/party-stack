/** Join path segments with one `/` between them, as an absolute pathname: `join("a/", "/b")` is `/a/b`. */
export function join(...segments: string[]): string {
    const normalizedSegments = segments
        .filter((segment) => segment !== "" && segment !== "/")
        .map((segment) => segment.replace(/^\/+|\/+$/g, ""));
    const joinedPath = normalizedSegments.join("/");
    return joinedPath ? `/${joinedPath}` : "/";
}
