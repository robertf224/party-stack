import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";
import { embedModule } from "@party-stack/build-config/mixins/embed";
export default embedModule(defineLibraryConfig(withEffect({})), {
    entry: "src/guest.ts",
    source: "src/guestSource.ts",
    name: "guestSource",
});
