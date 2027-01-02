declare module "*.graph?raw" {
    const graph: string;
    export default graph;
}
declare module "*.graph.js" {
    const graph: string;
    export default graph;
}

declare module "*sum.wasm" {
    export function add(a: number, b: number): number;
}
