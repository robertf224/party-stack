#import <React/RCTBridgeModule.h>
#import <ReactCommon/RCTInteropTurboModule.h>
#import <ReactCommon/RCTTurboModuleWithJSIBindings.h>
#import <jsi/jsi.h>
#include <atomic>
#include <map>
#include <mutex>

@interface PartyStackWorkerModules : NSObject
+ (id)bindRuntime:(void *)rt scheduler:(void *)scheduler dispatch:(const void *)dispatch modules:(NSArray *)names;
@end

namespace {
using facebook::react::CallInvoker;
namespace jsi = facebook::jsi;
std::mutex schedulerMutex;
std::map<uintptr_t, std::weak_ptr<CallInvoker>> schedulers;
std::atomic<uintptr_t> nextId{1};

// Expo may dispatch after invalidation. An opaque number lets such a dispatch
// miss the registry without dereferencing a freed pointer or retaining a runtime.
void dispatchCallback(void *handle, int, void (^callback)()) noexcept {
  std::shared_ptr<CallInvoker> invoker;
  {
    std::lock_guard lock(schedulerMutex);
    auto it = schedulers.find(reinterpret_cast<uintptr_t>(handle));
    if (it != schedulers.end()) invoker = it->second.lock();
  }
  if (invoker) invoker->invokeAsync([callback](jsi::Runtime &) { callback(); });
}
struct WorkerScheduler {
  uintptr_t id = nextId++;
  explicit WorkerScheduler(const std::shared_ptr<CallInvoker> &invoker) {
    std::lock_guard lock(schedulerMutex);
    schedulers.emplace(id, invoker);
  }
  ~WorkerScheduler() {
    std::lock_guard lock(schedulerMutex);
    schedulers.erase(id);
  }
};
}

@interface PartyStackWorkerContext : NSObject <RCTBridgeModule, RCTTurboModule, RCTTurboModuleWithJSIBindings>
@end

@implementation PartyStackWorkerContext
RCT_EXPORT_MODULE()
+ (BOOL)requiresMainQueueSetup { return NO; }

- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:(const facebook::react::ObjCTurboModule::InitParams &)params {
  return std::make_shared<facebook::react::ObjCInteropTurboModule>(params);
}
- (void)installJSIBindingsWithRuntime:(jsi::Runtime &)rt callInvoker:(const std::shared_ptr<CallInvoker> &)invoker {
  auto scheduler = std::make_shared<WorkerScheduler>(invoker);
  auto name = jsi::PropNameID::forAscii(rt, "__installExpoWorkerModules");
  rt.global().setProperty(rt, name, jsi::Function::createFromHostFunction(rt, name, 1,
    [scheduler](jsi::Runtime &runtime, const jsi::Value &, const jsi::Value *args, size_t count) -> jsi::Value {
      if (count != 1) throw jsi::JSError(runtime, "Expected Expo worker module names.");
      auto classes = args[0].asObject(runtime).asArray(runtime);
      NSMutableArray *names = [NSMutableArray array];
      for (size_t i = 0; i < classes.size(runtime); ++i) {
        auto text = classes.getValueAtIndex(runtime, i).asString(runtime).utf8(runtime);
        [names addObject:[NSString stringWithUTF8String:text.c_str()]];
      }
      // Expo's core object owns the AppContext until this runtime is destroyed.
      [PartyStackWorkerModules bindRuntime:&runtime scheduler:reinterpret_cast<void *>(scheduler->id)
                                 dispatch:reinterpret_cast<const void *>(&dispatchCallback) modules:names];
      return jsi::Value::undefined();
    }));
}
@end
