import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";
const config = defineLibraryConfig(withEffect());
// Tests import Vite+ directly; avoid aliasing its Vitest re-export back to itself.
config.test = { ...config.test, alias: [] };
export default config;
