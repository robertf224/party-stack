// Omission follows the declared value type at both assembly and
// allocation. An unconstrained value still requires an explicit input.
type Optional<T> = {
    [K in keyof T]: undefined extends T[K] ? (unknown extends T[K] ? never : K) : never;
}[keyof T];
export type ProvidedInputs<T> = {
    readonly [K in Exclude<keyof T, Optional<T>>]: T[K];
} & {
    readonly [K in Optional<T>]?: T[K];
};
