#!/usr/bin/env node
import { configurePatches } from "./lib/setup-patches.mjs";

configurePatches("expo-worker", [
    {
        name: "@op-engineering/op-sqlite",
        version: "18.2.5",
        checks: {
            "ios/OPSQLite.mm": /installJSIBindingsWithRuntime:/,
            "cpp/OPDatabase.cpp": /runtimeState\(rt\)/,
        },
    },
]);
