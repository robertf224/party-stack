import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";
import { embedModule } from "@party-stack/build-config/mixins/embed";

const config = defineLibraryConfig(withEffect());
// These tests import Vite+'s test API directly. Aliasing its Vitest re-export
// back to itself creates a second runner context under workspace scheduling.
config.test = { ...config.test, alias: [] };
export default embedModule(config, {
    entry: "src/server/guest.ts",
    source: "src/server/guestSource.ts",
    name: "guestSource",
});
