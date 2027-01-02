import { z } from "zod";

export class ServiceError extends Error {
    constructor(
        message: string,
        readonly status?: number
    ) {
        super(message);
    }
}

const problem = z.object({ errorName: z.string().regex(/^[\w:.+-]+$/) });

/** Same-origin requests to Foundry services. Keep raw errors and response
 * bodies out of diagnostics. A status lets write callers distinguish an
 * explicit rejection from a lost acknowledgment. */
export function service(baseUrl: string, fetch: typeof globalThis.fetch, signal: AbortSignal) {
    const origin = new URL(baseUrl);
    if (origin.protocol !== "https:" || origin.username || origin.password)
        throw new Error("Expected an HTTPS Foundry target.");
    async function request(operation: string, path: string, options: RequestInit) {
        const url = new URL(path, origin.origin);
        if (url.origin !== origin.origin || url.username || url.password)
            throw new TypeError("Unexpected Foundry service origin.");
        const response = await fetch(url, {
            ...options,
            signal,
            redirect: "error",
        }).catch(() => {
            throw new ServiceError("Foundry could not " + operation + ".");
        });
        if (!response.ok) {
            // Never expose server-provided diagnostic text or invocation details.
            const detail = problem.safeParse(await response.json().catch(() => undefined));
            throw new ServiceError(
                "Foundry could not " +
                    operation +
                    " (HTTP " +
                    response.status +
                    (detail.success ? ", " + detail.data.errorName : "") +
                    ").",
                response.status
            );
        }
        return response;
    }
    async function json<T>(
        operation: string,
        path: string,
        schema: z.ZodType<T>,
        body?: unknown,
        options: { method?: string; headers?: Record<string, string> } = {}
    ) {
        const response = await request(operation, path, {
            method: body === undefined ? "GET" : "POST",
            ...options,
            headers: { "content-type": "application/json", ...options.headers },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const parsed = schema.safeParse(await response.json().catch(() => undefined));
        if (!parsed.success)
            throw new Error("Unexpected Foundry response while trying to " + operation + ".");
        return parsed.data;
    }
    return { request, json };
}
export type Service = ReturnType<typeof service>;
