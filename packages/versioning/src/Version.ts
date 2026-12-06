import { Number as Num, Order, Schema, String as Str } from "effect";

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A prerelease identifier: a non-negative integer, or letters, digits and hyphens. */
const Identifier = Schema.Union([
    NonNegativeInt,
    Schema.String.check(Schema.isPattern(/^[0-9A-Za-z-]+$/), Schema.isPattern(/\D/)),
]);

/**
 * A SemVer version without build metadata. Container image tags, which these versions
 * often become, cannot contain `+`, so anything that tells builds apart belongs in the
 * prerelease.
 */
export class Version extends Schema.Class<Version>("@party-stack/versioning/Version")({
    major: NonNegativeInt,
    minor: NonNegativeInt,
    patch: NonNegativeInt,
    prerelease: Schema.Array(Identifier),
}) {
    get isPrerelease(): boolean {
        return this.prerelease.length > 0;
    }

    override toString(): string {
        const core = `${this.major}.${this.minor}.${this.patch}`;
        return this.isPrerelease ? `${core}-${this.prerelease.join(".")}` : core;
    }
}

const compareIdentifier = (a: number | string, b: number | string): -1 | 0 | 1 => {
    if (typeof a === "number" && typeof b === "number") return Num.Order(a, b);
    // Numeric identifiers sort before alphanumeric ones.
    if (typeof a === "number") return -1;
    if (typeof b === "number") return 1;
    return Str.Order(a, b);
};

/** SemVer precedence: a prerelease sorts before the release it precedes. */
export const VersionOrder: Order.Order<Version> = (a, b) => {
    for (const part of ["major", "minor", "patch"] as const) {
        const order = Num.Order(a[part], b[part]);
        if (order !== 0) return order;
    }
    if (!a.isPrerelease || !b.isPrerelease) {
        return a.isPrerelease ? -1 : b.isPrerelease ? 1 : 0;
    }
    const length = Math.min(a.prerelease.length, b.prerelease.length);
    for (let index = 0; index < length; index++) {
        const order = compareIdentifier(a.prerelease[index]!, b.prerelease[index]!);
        if (order !== 0) return order;
    }
    return Num.Order(a.prerelease.length, b.prerelease.length);
};
