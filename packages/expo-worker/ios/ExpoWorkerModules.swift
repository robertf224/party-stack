import ExpoModulesCore

private final class WorkerModulesProvider: ModulesProvider {
  var names: Set<String> = []
  override func getModuleClasses() -> [ExpoModuleTupleType] {
    AppContext.modulesProvider().getModuleClasses().filter { names.contains(String(describing: $0.module)) }
  }
}

@objc(PartyStackWorkerModules)
final class ExpoWorkerModules: NSObject {
  @objc(bindRuntime:scheduler:dispatch:modules:)
  static func bind(runtime: UnsafeMutableRawPointer, scheduler: UnsafeMutableRawPointer,
                   dispatch: UnsafeRawPointer, modules: [String]) -> AnyObject {
    let context = AppContext()
    context.setRuntime(runtime, scheduler: scheduler, dispatch: dispatch)
    let provider = WorkerModulesProvider()
    provider.names = Set(modules)
    context.useModulesProvider(provider)
    return context
  }
}
