import { defineLibraryConfig } from "@party-stack/build-config";

export default defineLibraryConfig({
    test: { server: { deps: { inline: ["@effect/sql-sqlite-react-native"] } } },
});
