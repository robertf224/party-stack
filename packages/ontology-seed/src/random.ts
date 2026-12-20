export const invalid = (where: string, message: string): never => {
    throw new TypeError(`Seed ${where}: ${message}`);
};

// Independent address per property, row and draw. Visiting another table,
// sharding a benchmark or inserting a field never consumes a random draw.
export function stream(seed: number, path: string) {
    let word = seed ^ 0x811c9dc5;
    for (let i = 0; i < path.length; i++) word = Math.imul(word ^ path.charCodeAt(i), 0x01000193);
    return (row: number, draw = 0) => {
        let value = word + Math.imul(row, 0x9e3779b9) + Math.imul(draw, 0x85ebca6b);
        value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
        value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
        return ((value ^ (value >>> 16)) >>> 0) / 4294967296;
    };
}
