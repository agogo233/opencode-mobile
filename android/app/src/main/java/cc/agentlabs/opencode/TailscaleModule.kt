package cc.agentlabs.opencode

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableNativeMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager
import mobiletsnet.Forwarder
import mobiletsnet.Mobiletsnet
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean

class TailscalePackage : ReactPackage {
    override fun createNativeModules(reactContext: ReactApplicationContext) =
        listOf(TailscaleModule(reactContext))

    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}

// Debounce for the network-change node restart: a single Wi-Fi <-> data
// transition fires onAvailable + onCapabilitiesChanged + onLinkPropertiesChanged
// in quick succession; coalescing avoids restarting the node once per event.
private const val NETWORK_REBUILD_DEBOUNCE_MS = 1500L

// Thin bridge to the embedded tsnet forwarder (mobiletsnet AAR). All work runs
// on a single background executor because tsnet's connect path blocks for up
// to 60s; JS sees promises only.
class TailscaleModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    private val executor = Executors.newSingleThreadExecutor()
    private val forwarder: Forwarder = Mobiletsnet.newForwarder()

    // Serializes the SOCKS-proxy check-bind-assign sequence: the keyless
    // enrollment thread and the executor can both reach ensureSocks5Proxy,
    // and the Go side keeps only the last-bound listener — without the lock
    // the Kotlin port mirror could be left pointing at a replaced (dead)
    // listener.
    private val socksLock = Any()

    // Atomic: the enrollment thread and the executor can both reach the
    // watcher register/unregister paths, and destroy runs on its own thread;
    // compareAndSet keeps the flag and the actual callback registration in
    // step without a lock.
    private val networkWatcherRegistered = AtomicBoolean(false)

    // Guards the started-identity snapshot below against a concurrent stop()
    // clearing it mid-connect. The connect itself runs off this lock (it can
    // block for minutes), so stop() never waits on a connect.
    private val startLock = Any()

    // Guards shutdown() so the deprecated onCatalystInstanceDestroy() and the
    // current invalidate() can both fire without double-closing the forwarder.
    private val destroyOnce = AtomicBoolean(false)

    // Debounced network-change restart: coalesces the burst of connectivity
    // callbacks (onAvailable + onCapabilitiesChanged + onLinkPropertiesChanged
    // for the same transition) into one node restart.
    private val rebuildHandler = Handler(Looper.getMainLooper())
    private val nodeRestartRunnable = Runnable { restartNode() }
    // Last default interface we observed while the node was up; "" means no
    // default network. Used to detect a real interface switch or a loss+return.
    @Volatile
    private var lastDefaultIface = ""
    @Volatile
    private var networkLost = false

    // Set once the RN context is gone. The keyless-enrollment thread does not
    // run on the executor (which is shut down on destroy), so every start
    // task checks this flag first; combined with the Go-side refusal to
    // connect a closed forwarder it prevents reviving the node after destroy.
    @Volatile
    private var destroyed = false
    // Identity of the last start() so a repeated call with the same config can
    // skip the expensive close + reconnect (tsnet bring-up can take seconds).
    // Volatile: a keyless enrollment runs on its own thread while the shared
    // executor keeps serving other methods.
    @Volatile
    private var startedControlUrl: String? = null

    @Volatile
    private var startedAuthKey: String? = null

    @Volatile
    private var startedHostname: String? = null

    @Volatile
    private var startedEphemeral: Boolean = false

    override fun getName() = "Tailscale"

    // NativeEventEmitter requires these even though the module emits no
    // per-subscriber payload; keep them so addListener()/removeListener() on
    // the JS side do not warn or drop the subscription.
    @ReactMethod
    fun addListener(eventName: String) {}

    @ReactMethod
    fun removeListeners(count: Int) {}

    // Snapshot of the identity a running node was started with, captured under
    // startLock so a network-change restart reuses exactly the same config.
    private data class NodeIdentity(
        val controlUrl: String,
        val authKey: String,
        val hostname: String,
        val ephemeral: Boolean,
    )

    // RN 0.81 new architecture destroys native modules via invalidate(), not
    // the deprecated onCatalystInstanceDestroy(); the forwarder would
    // otherwise leak a live tsnet node (and its state directory lock) across
    // a ReactHost reload. Keep the deprecated hook too so legacy bridges that
    // still call it stay covered — destroyOnce makes the double call a no-op.
    override fun invalidate() {
        shutdown()
        super.invalidate()
    }

    @Suppress("DEPRECATION")
    override fun onCatalystInstanceDestroy() {
        shutdown()
    }

    private fun shutdown() {
        if (!destroyOnce.compareAndSet(false, true)) return
        destroyed = true
        unregisterNetworkWatcher()
        try {
            executor.execute {
                forwarder.close()
                clearStartedIdentity(keepAllowlist = false)
            }
        } catch (_: RejectedExecutionException) {
            // Already shut down; nothing to close.
        }
        // Graceful shutdown: the queued close task above still runs, but no
        // further work can be submitted after the catalyst instance is gone.
        executor.shutdown()
    }

    // keepAllowlist=false wipes the direct-connect target registry too; that
    // is only right when the RN context itself is gone. An explicit stop()
    // keeps the registry so a restart routes the already-registered targets
    // immediately instead of stranding active direct connections. The
    // allowlist is not identity material (host:port only), so keeping it
    // across stops does not widen the exposure.
    private fun clearStartedIdentity(keepAllowlist: Boolean) {
        synchronized(startLock) {
            startedControlUrl = null
            startedAuthKey = null
            startedHostname = null
            startedEphemeral = false
        }
        synchronized(socksLock) { TailscaleProxyState.socksPort = 0 }
        if (!keepAllowlist) {
            TailscaleProxyState.directHosts.clear()
            runCatching { forwarder.clearSocksTargets() }
        }
    }

    // Runs a task on the bridge executor. After the catalyst instance is
    // destroyed the executor is shut down; a late RN-bridge dispatch would
    // otherwise throw RejectedExecutionException at the call site and leave
    // the JS promise pending forever, so reject it explicitly instead.
    private fun dispatch(promise: Promise, task: () -> Unit) {
        try {
            executor.execute(task)
        } catch (_: RejectedExecutionException) {
            promise.reject("TS_SHUTDOWN", "Tailscale module destroyed", null)
        }
    }

    @ReactMethod
    fun start(controlUrl: String, authKey: String, hostname: String, ephemeral: Boolean, promise: Promise) {
        // The connect path blocks for up to 60s (auth key) or minutes (keyless
        // approval). Run it on a dedicated thread — never the shared executor —
        // so status()/forward()/stop() keep answering and the user can cancel a
        // slow connect instead of watching "Starting…" freeze the UI.
        Thread {
            try {
                if (destroyed) throw IllegalStateException("Tailscale module destroyed")
                val sameIdentity = synchronized(startLock) {
                    forwarder.getPhase() == "connected" &&
                        startedControlUrl == controlUrl &&
                        startedAuthKey == authKey &&
                        startedHostname == hostname &&
                        startedEphemeral == ephemeral
                }
                if (!sameIdentity) connectNode(authKey, controlUrl, hostname, ephemeral, onlyIfConnected = false)
                ensureSocks5Proxy()
                promise.resolve(statusMap())
            } catch (e: Exception) {
                // A stop/shutdown that raced this attempt surfaces the node's
                // authoritative state on the JS side (it calls refresh());
                // reject only genuine failures.
                promise.reject("TS_START", e.message, e)
            }
        }.apply { name = "tailscale-connect" }.start()
    }

    // Configures and (re)connects the node with the given identity. Shared by
    // the user start path and the network-change restart. onlyIfConnected
    // makes the restart path safe against a concurrent stop(): it re-checks
    // under startLock that the node is still up before tearing it down, so a
    // restart can never revive a node the user just stopped.
    private fun connectNode(
        authKey: String,
        controlUrl: String,
        hostname: String,
        ephemeral: Boolean,
        onlyIfConnected: Boolean,
    ) {
        // Interface info must be supplied before tsnet boots: Android denies
        // Go's netlink interface enumeration on API 30+.
        injectNetworkInterfaces()
        registerNetworkWatcher()
        synchronized(startLock) {
            if (onlyIfConnected && forwarder.getPhase() != "connected") return
            forwarder.close() // idempotent reset so a new config always applies
            TailscaleProxyState.socksPort = 0
            val stateDir = File(reactContext.filesDir, "tailscale").absolutePath
            forwarder.configureControl(authKey, controlUrl, hostname, stateDir)
            forwarder.setEphemeral(ephemeral)
            startedControlUrl = controlUrl
            startedAuthKey = authKey
            startedHostname = hostname
            startedEphemeral = ephemeral
        }
        forwarder.connect()
        ensureSocks5Proxy()
    }

    @ReactMethod
    fun stop(promise: Promise) {
        dispatch(promise) {
            try {
                forwarder.close()
                // A stopped node has no interface to watch: drop the callback so
                // a background network change cannot trigger a node restart.
                unregisterNetworkWatcher()
                // Don't keep the identity (incl. the auth key) in memory once
                // the user explicitly stopped the node; the direct-connect
                // target registry survives so a restart reconnects instantly.
                clearStartedIdentity(keepAllowlist = true)
                forwarder.clearAuthKey()
                promise.resolve(statusMap())
            } catch (e: Exception) {
                promise.reject("TS_STOP", e.message, e)
            }
        }
    }

    @ReactMethod
    fun reset(promise: Promise) {
        dispatch(promise) {
            try {
                // Removes the enrolled identity from disk so the next start
                // re-enrolls; the configured server/name survive. The forwarder
                // is closed (and any in-flight connect drained) first.
                forwarder.forget()
                clearStartedIdentity(keepAllowlist = true)
                promise.resolve(statusMap())
            } catch (e: Exception) {
                promise.reject("TS_RESET", e.message, e)
            }
        }
    }

    @ReactMethod
    fun status(promise: Promise) {
        dispatch(promise) {
            try {
                promise.resolve(statusMap())
            } catch (e: Exception) {
                promise.reject("TS_STATUS", e.message, e)
            }
        }
    }

    // Opens a loopback forward to the target opencode server. Resolves with
    // { id, port } — the app then talks to http://127.0.0.1:<port>.
    @ReactMethod
    fun forward(targetUrl: String, promise: Promise) {
        dispatch(promise) {
            try {
                val id = forwarder.startForwardAuto(targetUrl, 0)
                val map = WritableNativeMap()
                map.putString("id", id)
                // gomobile maps Go int to Java long; JS wants a Number port.
                map.putInt("port", forwarder.getForwardLocalPort(id).toInt())
                promise.resolve(map)
            } catch (e: Exception) {
                promise.reject("TS_FORWARD", e.message, e)
            }
        }
    }

    @ReactMethod
    fun stopForward(id: String, promise: Promise) {
        dispatch(promise) {
            try {
                forwarder.stopForward(id)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("TS_STOP_FORWARD", e.message, e)
            }
        }
    }

    // Precise liveness check: the forward with this exact ID is still
    // registered (and therefore its loopback port is being served).
    @ReactMethod
    fun isForwardAlive(id: String, promise: Promise) {
        dispatch(promise) {
            try {
                promise.resolve(forwarder.getForwardLocalPort(id) != 0L)
            } catch (e: Exception) {
                promise.reject("TS_FORWARD_ALIVE", e.message, e)
            }
        }
    }

    // The JS store owns the node's only forward; this lets it retire
    // everything (including leftovers from a dev-time reload) before opening
    // the one it needs.
    @ReactMethod
    fun stopAllForwards(promise: Promise) {
        dispatch(promise) {
            try {
                forwarder.stopAll()
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("TS_STOP_ALL", e.message, e)
            }
        }
    }

    // Direct-connect mode: one loopback SOCKS5 proxy serves every registered
    // target through the global OkHttp proxy selector. Rebuilt on every start
    // (the Go side replaces the listener, last configuration wins) so the
    // cached port can never point at a dead listener. Non-fatal: the node is
    // up either way, direct mode just stays unavailable (socksPort stays 0).
    // doStart flips directMode before starting the node, so this reflects the
    // mode the upcoming connections will use. Relay mode keeps no listener at
    // all, matching the pre-direct-connect behavior.
    private fun ensureSocks5Proxy() {
        synchronized(socksLock) {
            if (!TailscaleProxyState.directMode) {
                if (TailscaleProxyState.socksPort != 0) {
                    forwarder.stopSocks5()
                    TailscaleProxyState.socksPort = 0
                }
                return
            }
            runCatching {
                TailscaleProxyState.socksPort = forwarder.startSocks5(0).toInt()
            }.onFailure {
                // Never leave a stale port behind: the selector would route into
                // a dead listener. Fail closed instead (socksPort stays 0).
                TailscaleProxyState.socksPort = 0
            }
        }
    }

    // ---- Direct-connect mode: routing switch + target allowlist ----

    @ReactMethod
    fun setDirectMode(enabled: Boolean, promise: Promise) {
        TailscaleProxyState.directMode = enabled
        promise.resolve(null)
    }

    // Registers a canonical "host:port" target for direct mode. The same
    // allowlist is mirrored into the Go proxy as a second gate; the Go side
    // is written first so a bridge failure can never leave the Java selector
    // allowing a target the Go gate would reject.
    @ReactMethod
    fun registerDirectHost(target: String, promise: Promise) {
        dispatch(promise) {
            val normalized = target.trim().lowercase()
            forwarder.allowSocksTarget(normalized)
            TailscaleProxyState.directHosts.add(normalized)
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun unregisterDirectHost(target: String, promise: Promise) {
        dispatch(promise) {
            val normalized = target.trim().lowercase()
            forwarder.disallowSocksTarget(normalized)
            TailscaleProxyState.directHosts.remove(normalized)
            promise.resolve(null)
        }
    }

    // Idempotent lazy (re)start of the direct-mode SOCKS listener, so a
    // one-off start failure at node start self-heals on the next direct
    // target registration instead of staying invisible until a restart.
    // Resolves the live loopback port, or 0 when unavailable (node not
    // connected or the listener failed to bind). Callers still check
    // directMode themselves before routing.
    @ReactMethod
    fun ensureDirectProxy(promise: Promise) {
        dispatch(promise) {
            try {
                if (TailscaleProxyState.directMode && forwarder.getPhase() == "connected" && forwarder.getSocksPort() == 0L) {
                    ensureSocks5Proxy()
                }
                // Resolve the Go-side authoritative port, and only while
                // connected: a stale Kotlin mirror must never read as live.
                val port = if (forwarder.getPhase() == "connected") forwarder.getSocksPort().toInt() else 0
                promise.resolve(port)
            } catch (e: Exception) {
                promise.reject("TS_SOCKS", e.message, e)
            }
        }
    }

    private fun statusMap(): WritableNativeMap {
        // Use the primitive getters: gomobile struct-returning methods are not
        // usable from Kotlin here, and these map 1:1 onto the State fields.
        val map = WritableNativeMap()
        map.putString("phase", forwarder.getPhase())
        map.putString("hostname", forwarder.getHostname())
        map.putString("error", forwarder.getLastError())
        map.putString("loginUrl", forwarder.getLoginURL())
        map.putInt("socksPort", TailscaleProxyState.socksPort)
        val addresses = WritableNativeMap()
        addresses.putString("ipv4", forwarder.getTailscaleIPv4())
        addresses.putString("ipv6", forwarder.getTailscaleIPv6())
        map.putMap("addresses", addresses)
        return map
    }

    // ---- Android network interface injection (tsnet cannot read netlink) ----

    private fun connectivity() =
        reactContext.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager

    private fun injectNetworkInterfaces(): String {
        val cm = connectivity()
        val payload = JSONArray()
        var defaultIfName = ""
        var defaultGateway = ""
        cm.activeNetwork?.let { network ->
            cm.getLinkProperties(network)?.let { props ->
                props.interfaceName?.let { defaultIfName = it }
                for (route in props.routes) {
                    if (route.isDefaultRoute) {
                        defaultGateway = route.gateway?.hostAddress ?: ""
                        break
                    }
                }
            }
        }
        for (network in cm.allNetworks) {
            val props = cm.getLinkProperties(network) ?: continue
            val name = props.interfaceName ?: continue
            val caps = cm.getNetworkCapabilities(network)
            val iface = JSONObject()
            iface.put("name", name)
            // A real interface index matters to tailscale's netmon: it keys
            // link state by index, so a constant 0 for every interface makes
            // address/link-change correlation unreliable. LinkProperties has no
            // index, so look it up by name (best-effort; 0 when unavailable).
            val ifIndex = runCatching { java.net.NetworkInterface.getByName(name)?.index ?: 0 }.getOrDefault(0)
            iface.put("index", ifIndex)
            iface.put("mtu", if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) props.mtu else 1500)
            // Only a network the OS considers internet-capable is usable for
            // tsnet traffic; a captive/isolated network must read as down.
            iface.put("up", caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET))
            iface.put("broadcast", true)
            iface.put("loopback", false)
            iface.put("pointToPoint", false)
            iface.put("multicast", true)
            val addrs = JSONArray()
            for (la in props.linkAddresses) {
                val ip = la.address.hostAddress ?: continue
                val addr = JSONObject()
                addr.put("ip", ip)
                addr.put("prefixLen", la.prefixLength)
                addrs.put(addr)
            }
            iface.put("addrs", addrs)
            payload.put(iface)
        }
        forwarder.setAndroidNetworkInterfaces(payload.toString(), defaultIfName)
        if (defaultGateway.isNotEmpty()) forwarder.setAndroidDefaultGateway(defaultGateway)
        return defaultIfName
    }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = networkChanged()
        override fun onLost(network: Network) = networkChanged()
        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) = networkChanged()
        override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) = networkChanged()
    }

    // One entry point for every connectivity event: re-feed the interface
    // snapshot (so tsnet's netmon sees the new addresses) and, when the
    // default interface actually switched or was lost+returned while the node
    // was connected, schedule a debounced node restart. The restart is the
    // only reliable way to make tsnet re-bind its sockets to the new network —
    // Android runs netmon's link monitor on a 10-minute poll, so the change
    // would otherwise go unnoticed for up to that long.
    private fun networkChanged() {
        try {
            val iface = injectNetworkInterfaces()
            if (forwarder.getPhase() != "connected") {
                lastDefaultIface = iface
                networkLost = iface.isEmpty()
                return
            }
            if (iface.isEmpty()) {
                // Network fully lost: record it and wait for it to come back.
                networkLost = true
                lastDefaultIface = ""
                return
            }
            val changed = networkLost || (lastDefaultIface.isNotEmpty() && iface != lastDefaultIface)
            lastDefaultIface = iface
            networkLost = false
            if (changed) scheduleNodeRestart()
        } catch (_: Exception) {
            // Best effort; the next callback retries.
        }
    }

    // Coalesces the callback burst for one network transition into a single
    // restart. Posting on the main looper keeps the callbacks (which arrive on
    // ConnectivityManager's binder threads) from racing each other.
    private fun scheduleNodeRestart() {
        if (destroyed) return
        rebuildHandler.removeCallbacks(nodeRestartRunnable)
        rebuildHandler.postDelayed(nodeRestartRunnable, NETWORK_REBUILD_DEBOUNCE_MS)
    }

    private fun restartNode() {
        if (destroyed || forwarder.getPhase() != "connected") return
        val identity = synchronized(startLock) {
            NodeIdentity(
                startedControlUrl ?: "",
                startedAuthKey ?: "",
                startedHostname ?: "",
                startedEphemeral,
            )
        }
        Thread {
            try {
                // connectNode re-checks the phase under startLock, so a stop()
                // that lands between here and the configure cannot be revived.
                connectNode(identity.authKey, identity.controlUrl, identity.hostname, identity.ephemeral, onlyIfConnected = true)
                emitStatusChanged()
            } catch (_: Exception) {
                emitStatusChanged()
            }
        }.apply { name = "tailscale-restart" }.start()
    }

    // Tell JS the node (re)started so the store can refresh its phase and the
    // active client can be rebuilt against a fresh loopback target. Best
    // effort: if the RN bridge is mid-reload this is a no-op and the existing
    // status poll / SSE reconnect heal covers the recovery.
    @Suppress("DEPRECATION")
    private fun emitStatusChanged() {
        runCatching {
            val emitter = reactContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            emitter?.emit("tailscaleStatusChanged", statusMap())
        }
    }

    private fun registerNetworkWatcher() {
        // Reserve the flag first so two concurrent registrations can't double
        // register; roll it back when registration throws so a later start can
        // retry instead of being stuck unregistered forever.
        if (!networkWatcherRegistered.compareAndSet(false, true)) return
        try {
            connectivity().registerDefaultNetworkCallback(networkCallback)
        } catch (_: Exception) {
            networkWatcherRegistered.set(false)
        }
    }

    private fun unregisterNetworkWatcher() {
        if (!networkWatcherRegistered.compareAndSet(true, false)) return
        try {
            connectivity().unregisterNetworkCallback(networkCallback)
        } catch (_: Exception) {
            // callback may already be gone with the process
        }
    }
}
