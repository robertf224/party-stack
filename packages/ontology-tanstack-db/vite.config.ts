import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";

export default defineLibraryConfig(
    withEffect({
        pack: { copy: "../../patches/setup-patches.mjs" },
        run: {
            tasks: {
                "verify-distribution": {
                    command: "node ../../patches/verify-distribution.mjs",
                    dependsOn: ["build", "@party-stack/expo-worker#build"],
                    cache: false,
                },
            },
        },
    })
);
