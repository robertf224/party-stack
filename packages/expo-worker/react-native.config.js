export default {
    dependency: {
        platforms: {
            ios: null,
            android: {
                packageImportPath: "import dev.partystack.worker.PartyStackWorkerPackage;",
                packageInstance: "new PartyStackWorkerPackage()",
            },
        },
    },
};
