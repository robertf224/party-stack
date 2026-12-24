import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";

export default defineLibraryConfig(
    withEffect({
        // Never cache results or logs from a caller-supplied disposable server.
        ...(process.env.PARTY_STACK_TEST_POSTGRES_URL && {
            run: { tasks: { test: { cache: false } } },
        }),
        pack: {
            entry: [
                "src/**/*.{ts,tsx}",
                "!src/**/*.d.ts",
                "!src/**/*.test.{ts,tsx}",
                "!src/**/*.bench.{ts,tsx}",
                "!src/**/*.setup.{ts,tsx}",
            ],
        },
        test: {
            include: [],
            projects: [
                {
                    extends: true,
                    test: {
                        name: "unit",
                        include: ["src/**/*.test.ts"],
                        exclude: ["src/postgres.test.ts", "src/postgres-tenancy.test.ts"],
                    },
                },
                {
                    extends: true,
                    test: {
                        name: "postgres",
                        include: ["src/postgres.test.ts", "src/postgres-tenancy.test.ts"],
                        globalSetup: ["src/postgres.setup.ts"],
                    },
                },
            ],
        },
    })
);
