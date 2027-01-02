import { defineLibraryConfig } from "@party-stack/build-config";
import { embedModule } from "@party-stack/build-config/mixins/embed";
export default embedModule(defineLibraryConfig(), {
    entry: "src/config/runtime.ts",
    source: "src/config/runtimeSource.ts",
    name: "runtimeSource",
});
