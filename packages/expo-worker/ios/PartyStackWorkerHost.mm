#import <React/RCTBundleManager.h>
#import <React/RCTDevMenu.h>
#import <React/RCTEventEmitter.h>
#import <React/RCTReloadCommand.h>
#import <ReactCommon/RCTHost.h>
#import <ReactCommon/RCTInteropTurboModule.h>
#import <React_RCTAppDelegate/RCTDefaultReactNativeFactoryDelegate.h>
#import <react/renderer/runtimescheduler/RuntimeSchedulerBinding.h>
#include <atomic>
#include <mutex>
#include <thread>

namespace jsi = facebook::jsi;
using facebook::react::RuntimeScheduler;

// Only the scheduler can supply a runtime reference. Queued work captures a generation
// and checks it again on the destination thread before looking up the JS listener.
struct PartyStackWorkerGeneration {
  std::atomic<bool> alive{true};
  std::atomic<bool> initialized{false};
  std::mutex mutex;
  std::weak_ptr<RuntimeScheduler> scheduler;
};

typedef void (^WorkerEvent)(NSString *kind, NSString *payload);
@interface PartyStackWorkerInstanceFactory : RCTReactNativeFactory <RCTHostDelegate>
@property(nonatomic) std::shared_ptr<PartyStackWorkerGeneration> generation;
@property(nonatomic, copy) WorkerEvent emit;
@end

@implementation PartyStackWorkerInstanceFactory
- (void)host:(RCTHost *)host didInitializeRuntime:(jsi::Runtime &)rt {
  auto generation = self.generation;
  if (!generation->alive.load() || generation->initialized.exchange(true))
    return;
  auto binding = facebook::react::RuntimeSchedulerBinding::getBinding(rt);
  if (!binding) {
    self.emit(@"error", @"Worker runtime scheduler is unavailable");
    return;
  }
  {
    std::lock_guard lock(generation->mutex);
    generation->scheduler = binding->getRuntimeScheduler();
  }
#if RCT_DEV
  auto threadProbe = jsi::PropNameID::forAscii(rt, "__partyStackWorkerOnJSThread");
  auto jsThread = std::this_thread::get_id();
  rt.global().setProperty(
      rt, threadProbe,
      jsi::Function::createFromHostFunction(
          rt, threadProbe, 0,
          [jsThread](jsi::Runtime &, const jsi::Value &, const jsi::Value *, size_t) -> jsi::Value {
            return jsThread == std::this_thread::get_id() && ![NSThread isMainThread];
          }));
#endif
  WorkerEvent emit = self.emit;
  auto name = jsi::PropNameID::forAscii(rt, "__partyStackWorkerSend");
  rt.global().setProperty(
      rt, name,
      jsi::Function::createFromHostFunction(
          rt, name, 2,
          [generation, emit](jsi::Runtime &runtime, const jsi::Value &, const jsi::Value *args, size_t count) {
            if (generation->alive.load() && count == 2) {
              auto kind = args[0].asString(runtime).utf8(runtime);
              auto data = args[1].asString(runtime).utf8(runtime);
              emit([NSString stringWithUTF8String:kind.c_str()],
                   [[NSString alloc] initWithBytes:data.data()
                                            length:data.size()
                                          encoding:NSUTF8StringEncoding]);
            }
            return jsi::Value::undefined();
          }));
}
- (void)host:(RCTHost *)host
    didReceiveJSErrorStack:(NSArray *)stack
                   message:(NSString *)message
           originalMessage:(NSString *)original
                      name:(NSString *)name
            componentStack:(NSString *)component
               exceptionId:(NSUInteger)exceptionId
                   isFatal:(BOOL)fatal
                 extraData:(NSDictionary *)extra {
  if (fatal)
    self.emit(@"error", message);
}
@end

@interface PartyStackWorkerInstance : NSObject
@property(nonatomic) std::shared_ptr<PartyStackWorkerGeneration> generation;
@property(nonatomic, strong) RCTDefaultReactNativeFactoryDelegate *engine;
@property(nonatomic, strong) PartyStackWorkerInstanceFactory *factory;
@property(nonatomic, strong) RCTRootViewFactory *root;
@property(nonatomic, strong) NSURL *file;
@property(nonatomic, strong) NSString *startupFrame;
@property(nonatomic) BOOL attached;
- (void)deliver:(NSString *)frame;
- (void)stop;
@end
@implementation PartyStackWorkerInstance
- (void)deliver:(NSString *)frame {
  auto generation = self.generation;
  std::shared_ptr<RuntimeScheduler> scheduler;
  {
    std::lock_guard lock(generation->mutex);
    scheduler = generation->scheduler.lock();
  }
  if (scheduler && generation->alive.load()) {
    scheduler->scheduleWork([generation, frame](jsi::Runtime &rt) {
      if (!generation->alive.load())
        return;
      auto receive = rt.global().getPropertyAsFunction(rt, "__partyStackWorkerReceive");
      receive.call(rt, jsi::String::createFromUtf8(rt, frame.UTF8String));
    });
  }
}
- (void)stop {
  if (!self.generation->alive.exchange(false))
    return;
  self.startupFrame = nil;
  // RCTHost invalidates the instance, TurboModules and timers on the worker's own
  // queues. OP-SQLite invalidates its runtime generation and drains its connections.
  self.root.reactHost = nil;
  self.root = nil;
  self.factory = nil;
  self.engine = nil;
  if (self.file)
    [[NSFileManager defaultManager] removeItemAtURL:self.file error:nil];
}
@end

@interface PartyStackWorkerHost : RCTEventEmitter <RCTTurboModule>
@end
@implementation PartyStackWorkerHost {
  NSMutableDictionary<NSString *, PartyStackWorkerInstance *> *_hosts;
  std::atomic<bool> _invalidated;
}
RCT_EXPORT_MODULE()
+ (BOOL)requiresMainQueueSetup {
  return NO;
}
- (dispatch_queue_t)methodQueue {
  return dispatch_get_main_queue();
}
- (NSArray *)supportedEvents {
  return @[ @"partyStackWorkerEvent" ];
}
- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params {
  return std::make_shared<facebook::react::ObjCInteropTurboModule>(params);
}
- (instancetype)init {
  if ((self = [super init])) {
    _hosts = [NSMutableDictionary new];
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(reloading:)
                                                 name:RCTTriggerReloadCommandNotification
                                               object:nil];
  }
  return self;
}
- (void)stopAll {
  for (PartyStackWorkerInstance *host in _hosts.allValues)
    [host stop];
  [_hosts removeAllObjects];
}
- (void)reloading:(NSNotification *)note {
  if ([NSThread isMainThread])
    [self stopAll];
  else
    dispatch_async(dispatch_get_main_queue(), ^{
      [self stopAll];
    });
}
- (void)invalidate {
  _invalidated.store(true);
  [[NSNotificationCenter defaultCenter] removeObserver:self];
  [self reloading:nil];
  [super invalidate];
}
RCT_EXPORT_METHOD(start : (NSString *)workerId source : (NSString *)source) {
  if (_invalidated.load())
    return;
  if (_hosts[workerId]) {
    [self
        sendEventWithName:@"partyStackWorkerEvent"
                     body:@{@"id" : workerId, @"kind" : @"error", @"payload" : @"Duplicate worker generation"}];
    return;
  }
  PartyStackWorkerInstance *host = [PartyStackWorkerInstance new];
  host.generation = std::make_shared<PartyStackWorkerGeneration>();
  _hosts[workerId] = host;
  // Encode and write large Metro sources away from the UI thread. Use a native
  // random file name so an entry identifier never participates in path selection.
  NSURL *file = [[NSURL fileURLWithPath:NSTemporaryDirectory()]
      URLByAppendingPathComponent:[NSUUID.UUID.UUIDString stringByAppendingPathExtension:@"jsbundle"]];
  __weak PartyStackWorkerHost *owner = self;
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    NSError *error = nil;
    [source writeToURL:file atomically:YES encoding:NSUTF8StringEncoding error:&error];
    dispatch_async(dispatch_get_main_queue(), ^{
      PartyStackWorkerHost *module = owner;
      if (!module || module->_invalidated.load() || !host.generation->alive.load()) {
        [[NSFileManager defaultManager] removeItemAtURL:file error:nil];
        return;
      }
      if (error) {
        [module->_hosts removeObjectForKey:workerId];
        [module
            sendEventWithName:@"partyStackWorkerEvent"
                         body:@{@"id" : workerId, @"kind" : @"error", @"payload" : error.localizedDescription}];
        return;
      }
      host.file = file;
      host.engine = [RCTDefaultReactNativeFactoryDelegate new];
      host.engine.dependencyProvider = [NSClassFromString(@"RCTAppDependencyProvider") new];
      host.factory = [[PartyStackWorkerInstanceFactory alloc] initWithDelegate:host.engine releaseLevel:Stable];
      host.factory.generation = host.generation;
      __weak PartyStackWorkerInstance *weakHost = host;
      host.factory.emit = ^(NSString *kind, NSString *payload) {
        dispatch_async(dispatch_get_main_queue(), ^{
          PartyStackWorkerHost *parent = owner;
          PartyStackWorkerInstance *current = weakHost;
          if (!parent || parent->_invalidated.load() || !current || parent->_hosts[workerId] != current)
            return;
          if ([kind isEqualToString:@"attached"]) {
            current.attached = YES;
            if (current.startupFrame)
              [current deliver:current.startupFrame];
            current.startupFrame = nil;
          } else {
            [parent sendEventWithName:@"partyStackWorkerEvent"
                                 body:@{@"id" : workerId, @"kind" : kind, @"payload" : payload}];
          }
        });
      };
      RCTRootViewFactoryConfiguration *config = [[RCTRootViewFactoryConfiguration alloc] initWithBundleURL:file
                                                                                            newArchEnabled:YES];
      config.jsRuntimeConfiguratorDelegate = host.engine;
      host.root = [[RCTRootViewFactory alloc]
          initWithTurboModuleDelegate:(id<RCTTurboModuleManagerDelegate>)host.factory
                         hostDelegate:host.factory
                        configuration:config];
      RCTDevMenuConfiguration *menu = [RCTDevMenuConfiguration defaultConfiguration];
#if RCT_DEV_MENU
      menu = [[RCTDevMenuConfiguration alloc] initWithDevMenuEnabled:NO
                                                 shakeGestureEnabled:NO
                                            keyboardShortcutsEnabled:NO];
#endif
      [host.root initializeReactHostWithLaunchOptions:nil
                                  bundleConfiguration:[RCTBundleConfiguration defaultConfiguration]
                                 devMenuConfiguration:menu];
    });
  });
}
RCT_EXPORT_METHOD(post : (NSString *)workerId frame : (NSString *)frame) {
  PartyStackWorkerInstance *host = _hosts[workerId];
  if (!host || _invalidated.load())
    return;
  if (host.attached)
    [host deliver:frame];
  else if (!host.startupFrame)
    host.startupFrame = frame;
}
RCT_EXPORT_METHOD(stop : (NSString *)workerId) {
  [_hosts[workerId] stop];
  [_hosts removeObjectForKey:workerId];
}
@end
