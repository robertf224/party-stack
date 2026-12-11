import type { ElementsValue } from "@party-stack/ontology-ui";

/** Helpers both catalogs share. */

const palette = [
    "#5b5bd6",
    "#0d9488",
    "#d97706",
    "#db2777",
    "#2563eb",
    "#16a34a",
    "#9333ea",
    "#dc2626",
    "#0891b2",
    "#65a30d",
];

/** A stable color for a name. */
export const avatarColor = (name: string): string => {
    let hash = 0;
    for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) | 0;
    return palette[Math.abs(hash) % palette.length]!;
};
export const initials = (name: string): string =>
    name
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((part) => part[0]!.toUpperCase())
        .join("");
/** A value as display text: numbers grouped, timestamps as dates, missing as empty. */
export const numberText = (value: unknown): string => {
    if (value === null || value === undefined) return "";
    if (typeof value === "number")
        return Number.isInteger(value) ? value.toLocaleString("en-US") : value.toFixed(1);
    if (typeof value === "string") return value;
    if (typeof value === "boolean") return value ? "Yes" : "No";
    return String(value as string);
};
/** A transition's view-transition name, from its name and object key. */
export const transitionName = (transition: unknown): string | undefined => {
    if (!transition || typeof transition !== "object") return undefined;
    const { name, key } = transition as { name?: unknown; key?: unknown };
    if (typeof name !== "string" || key === undefined || key === null) return undefined;
    return `${name}-${String(key as string)}`.replace(/[^a-zA-Z0-9_-]/g, "_");
};

/** Host-side formatting for `text`'s `format` prop: locale and clock belong to the host. */
export const formatValue = (value: unknown, format: unknown): string => {
    if (typeof value === "string" && (format === "date" || format === "datetime")) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return value;
        return date.toLocaleString("en-US", {
            month: "short",
            day: "numeric",
            year: "numeric",
            timeZone: "UTC",
            ...(format === "datetime" ? { hour: "numeric", minute: "2-digit" } : {}),
        });
    }
    return numberText(value);
};

/** A choice field's options, literal or one per data row; values keep their types. */
export const choiceOptions = (
    props: Readonly<Record<string, any>>,
    resolveSlot: (
        slot: ElementsValue | undefined,
        locals: Readonly<Record<string, unknown>>
    ) => Record<string, any>
): { value: unknown; label: string }[] =>
    props.options
        ? (props.options as { value: unknown; label: string }[])
        : ((props.items as Record<string, unknown>[] | undefined) ?? []).map((item) => {
              const option = resolveSlot(props.option as ElementsValue, { [props.as as string]: item });
              return { value: option.value, label: String(option.label ?? option.value ?? "") };
          });
