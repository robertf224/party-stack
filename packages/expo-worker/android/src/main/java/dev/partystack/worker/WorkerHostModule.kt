package dev.partystack.worker

import android.app.Application
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import com.facebook.react.ReactHost
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.*
import com.facebook.react.common.annotations.UnstableReactNativeAPI
import com.facebook.react.defaults.DefaultComponentsRegistry
import com.facebook.react.defaults.DefaultReactHostDelegate
import com.facebook.react.defaults.DefaultTurboModuleManagerDelegate
import com.facebook.react.fabric.ComponentFactory
import com.facebook.react.runtime.ReactHostImpl
import com.facebook.react.shell.MainReactPackage
import com.facebook.react.uimanager.ViewManager
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

@OptIn(UnstableReactNativeAPI::class)
internal class WorkerHostModule(private val parent: ReactApplicationContext) : ReactContextBaseJavaModule(parent) {
  private class Session {
    var host: ReactHost? = null
    var file: File? = null
    var attached = false
    var startup: String? = null
  }

  // All session state is confined to the main looper. Both React hosts own their JS queues.
  private val main = Handler(Looper.getMainLooper())
  private val invalidated = AtomicBoolean(false)
  private val sessions = mutableMapOf<String, Session>()
  override fun getName() = "PartyStackWorkerHost"

  @ReactMethod fun addListener(event: String) {}
  @ReactMethod fun removeListeners(count: Double) {}

  private fun emit(id: String, kind: String, payload: String) {
    if (invalidated.get() || !parent.hasActiveReactInstance()) return
    val event = Arguments.createMap().apply {
      putString("id", id)
      putString("kind", kind)
      putString("payload", payload)
    }
    parent.emitDeviceEvent("partyStackWorkerEvent", event)
  }

  @ReactMethod fun start(id: String, code: String) {
    main.post {
      if (invalidated.get()) return@post
      if (sessions.containsKey(id)) {
        emit(id, "error", "Duplicate worker session")
        return@post
      }
      val session = Session()
      sessions[id] = session
      io.execute {
        var scratch: File? = null
        try {
          val file = File.createTempFile("party-worker-", ".jsbundle", parent.cacheDir)
          scratch = file
          file.writeText(code)
          main.post {
            if (invalidated.get() || sessions[id] !== session) {
              file.delete()
              return@post
            }
            session.file = file
            try {
              launch(id, session, file)
            } catch (e: Exception) {
              emit(id, "error", e.toString())
              close(id)
            }
          }
        } catch (e: Exception) {
          scratch?.delete()
          main.post { if (sessions[id] === session) { emit(id, "error", e.toString()); close(id) } }
        }
      }
    }
  }

  private fun launch(id: String, session: Session, file: File) {
    val portPackage = object : ReactPackage {
      override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
      override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> =
        listOf(WorkerPort(context) { kind, payload ->
          main.post {
            if (invalidated.get() || sessions[id] !== session) return@post
            if (kind == "attached") {
              session.attached = true
              session.startup?.let { deliver(session, it) }
              session.startup = null
            } else emit(id, kind, payload)
          }
        })
    }
    val metadata = parent.packageManager.getApplicationInfo(parent.packageName, PackageManager.GET_META_DATA).metaData
    val requested = metadata?.getString("partyStackWorker.reactPackages").orEmpty().split(',').filter(String::isNotEmpty).toSet()
    // PackageList is generated in the application by RN autolinking. Use its factories
    // so custom constructor arguments match the application. Only selected packages
    // get to create modules against the child context.
    val generated = Class.forName("com.facebook.react.PackageList")
    val list = generated.getConstructor(Application::class.java).newInstance(parent.applicationContext)
    val linked = (generated.getMethod("getPackages").invoke(list) as List<*>).filterIsInstance<ReactPackage>()
    val selected = linked.filter { it is MainReactPackage || it.javaClass.name == "com.op.sqlite.OPSQLitePackage" || it.javaClass.name in requested }
    val missing = requested - selected.map { it.javaClass.name }.toSet()
    require(missing.isEmpty()) { "Worker React packages missing from native build: " + missing.joinToString() }
    val packages = selected + portPackage
    val delegate = DefaultReactHostDelegate(
      jsMainModulePath = "worker", jsBundleLoader = JSBundleLoader.createFileLoader(file.path),
      reactPackages = packages, turboModuleManagerDelegateBuilder = DefaultTurboModuleManagerDelegate.Builder(),
      exceptionHandler = { e -> main.post { if (sessions[id] === session) { emit(id, "error", e.toString()); close(id) } } },
    )
    val components = ComponentFactory().also { DefaultComponentsRegistry.register(it) }
    val host = ReactHostImpl(parent.applicationContext, delegate, components,
      bgExecutor = lifecycle, allowPackagerServerAccess = false, useDevSupport = false)
    session.host = host
    host.onHostResume(null)
    host.start()
  }

  @ReactMethod fun post(id: String, payload: String) {
    main.post {
      val session = sessions[id] ?: return@post
      if (invalidated.get()) return@post
      if (session.attached) deliver(session, payload) else session.startup = payload
    }
  }

  private fun deliver(session: Session, frame: String) {
    session.host?.currentReactContext?.emitDeviceEvent("partyStackWorkerMessage", frame)
  }

  @ReactMethod fun stop(id: String) { main.post { close(id) } }
  private fun close(id: String) {
    val session = sessions.remove(id) ?: return
    val host = session.host
    if (host == null) session.file?.delete()
    else host.destroy("Worker closed", null) { session.file?.delete() }
  }

  override fun invalidate() {
    invalidated.set(true)
    main.post { sessions.keys.toList().forEach(::close) }
    super.invalidate()
  }

  private companion object {
    val io = Executors.newSingleThreadExecutor()
    val lifecycle = Executors.newSingleThreadExecutor()
  }
}
