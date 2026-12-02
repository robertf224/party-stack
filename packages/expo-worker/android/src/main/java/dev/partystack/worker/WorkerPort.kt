package dev.partystack.worker

import android.content.pm.PackageManager
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import expo.modules.adapters.react.NativeModulesProxy
import expo.modules.adapters.react.ReactAdapterPackage
import expo.modules.core.ModuleRegistry
import expo.modules.kotlin.ExpoModulesHelper
import expo.modules.kotlin.ModulesProvider

/** The worker's ReactContext supplies its own JS executor and call invoker to Expo. */
internal class WorkerPort(
  private val context: ReactApplicationContext,
  private val outgoing: (String, String) -> Unit,
) : ReactContextBaseJavaModule(context) {
  private var proxy: NativeModulesProxy? = null
  override fun getName() = "PartyStackWorkerPort"

  @ReactMethod fun send(kind: String, payload: String) = outgoing(kind, payload)
  @ReactMethod(isBlockingSynchronousMethod = true)
  fun onJSThread() = context.isOnJSQueueThread

  @Synchronized
  @ReactMethod(isBlockingSynchronousMethod = true)
  fun installModules(names: ReadableArray): Boolean {
    if (proxy != null) return true
    val selected = names.toArrayList().toSet()
    val metadata = context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA).metaData
    val excluded = metadata?.getString("partyStackWorker.excludedExpoModules").orEmpty().split(',').toSet()
    val app = checkNotNull(ExpoModulesHelper.modulesProvider)
    val provider = object : ModulesProvider by app {
      override fun getModulesMap() = app.getModulesMap().filterKeys { type ->
        (type.simpleName in selected || type.name in selected) && type.name !in excluded
      }
    }
    val registry = ModuleRegistry(ReactAdapterPackage().createInternalModules(context), emptyList())
    val modules = NativeModulesProxy(context, registry, provider)
    proxy = modules
    registry.ensureIsInitialized()
    val interop = modules.kotlinInteropModuleRegistry
    interop.setLegacyModulesProxy(modules)
    interop.installJSIInterop()
    interop.emitOnCreate()
    return true
  }

  @Synchronized override fun invalidate() {
    proxy?.invalidate()
    proxy = null
    super.invalidate()
  }
}
