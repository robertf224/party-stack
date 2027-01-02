import { Schema } from "effect";
import { compileCheck } from "../checks.js";
import type { Check } from "../ir/generated/types.js";

type Details = Pick<Check, "code" | "message" | "path">;
// Only filters constructed here carry public validation diagnostics. Native
// schema issues may contain actual inputs and must still be redacted.
const diagnostics = new WeakMap<object, Details>();
export function checkDetails(filter: object) {
    return diagnostics.get(filter);
}
export function valueCheck(check: Check) {
    const { passes } = compileCheck(check);
    const filter = Schema.makeFilter<unknown>(
        (value) => passes({ value }) || (check.message ?? "Value failed a check.")
    );
    diagnostics.set(filter, { code: check.code, message: check.message, path: check.path });
    return filter;
}
