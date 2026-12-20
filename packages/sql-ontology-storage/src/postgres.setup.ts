import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { TestProject } from "vite-plus/test/node";

export const startPostgres = () =>
    new PostgreSqlContainer("postgres:18-alpine")
        .withCommand(["postgres", "-c", "wal_level=logical"])
        .start();

export default async function setup(project: TestProject) {
    // Share the benchmark's explicit, disposable database override. Normal CI
    // uses an isolated container and never reads a developer's DATABASE_URL.
    const url = process.env.PARTY_STACK_TEST_POSTGRES_URL;
    if (url) {
        project.provide("postgresUrl", url);
        return;
    }
    const postgres = await startPostgres();
    project.provide("postgresUrl", postgres.getConnectionUri());
    return async () => {
        await postgres.stop();
    };
}

declare module "vitest" {
    export interface ProvidedContext {
        postgresUrl: string;
    }
}
