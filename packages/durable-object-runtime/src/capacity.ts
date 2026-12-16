import { cloudflareCapacity } from "@party-stack/runtime";
import type { DurableObjectSQLiteStorage } from "./sqlite.js";

export const durableObjectCapacity = ({ sql }: DurableObjectSQLiteStorage, storageLimitBytes?: number) =>
    cloudflareCapacity({
        sql: typeof sql.databaseSize === "number" ? (sql as { readonly databaseSize: number }) : undefined,
        storageLimitBytes,
    });
