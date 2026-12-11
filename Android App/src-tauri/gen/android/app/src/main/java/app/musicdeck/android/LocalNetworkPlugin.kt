package app.musicdeck.android

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.DnsResolver
import android.net.InetAddresses
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import androidx.annotation.Keep
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.net.Inet6Address
import java.net.InetAddress

@Keep
@TauriPlugin(permissions = [Permission(strings = ["android.permission.ACCESS_LOCAL_NETWORK"], alias = "localNetwork")])
class LocalNetworkPlugin(private val host: Activity) : Plugin(host) {
    @Keep
    @InvokeArg
    class ServerArgs {
        lateinit var url: String
        var open: Boolean = false
        var resumeSaved: Boolean = false
        var requireLocalNetwork: Boolean = false
        var requestId: String? = null
    }

    @Keep
    @InvokeArg
    class CancelArgs {
        lateinit var requestId: String
    }

    private class GatewayCheck(val args: ServerArgs, val invoke: Invoke, val probe: GatewayProbe = GatewayProbe())
    private val ui = Handler(Looper.getMainLooper())
    private var resolutionTimeout: Runnable? = null
    private var resolution: CancellationSignal? = null
    private var pending: GatewayCheck? = null
    private val cancelled = linkedSetOf<String>()

    init {
        host.runOnUiThread {
            (host as? MainActivity)?.cancelGatewayCheck = { cancelPending() }
            (host as? LifecycleOwner)?.lifecycle?.addObserver(object : DefaultLifecycleObserver {
                override fun onDestroy(owner: LifecycleOwner) {
                    cancelPending()
                    cancelled.clear()
                }
            })
        }
    }

    @PermissionCallback
    fun localNetworkResult(invoke: Invoke) {
        val check = pending?.takeIf { it.invoke === invoke } ?: return
        if (getPermissionState("localNetwork") == PermissionState.GRANTED || (check.args.open && check.args.resumeSaved)) {
            probeOrOpen(check)
        } else {
            finish(check, "Allow Local network access in Android Settings for MusicDeck, then try again.")
        }
    }

    @Command
    fun checkServer(invoke: Invoke) {
        val args = invoke.parseArgs(ServerArgs::class.java)
        host.runOnUiThread {
            if (host.isDestroyed || host.isFinishing) {
                invoke.reject("Gateway check cancelled.")
                return@runOnUiThread
            }
            if (args.requestId?.let(cancelled::remove) == true) {
                invoke.reject("Gateway check cancelled.")
                return@runOnUiThread
            }
            if (pending != null) {
                invoke.reject("A MusicDeck gateway check is already running.")
                return@runOnUiThread
            }
            val check = GatewayCheck(args, invoke)
            pending = check
            if (Build.VERSION.SDK_INT < 37 || host.applicationInfo.targetSdkVersion < 37 ||
                getPermissionState("localNetwork") == PermissionState.GRANTED) probeOrOpen(check)
            else if (args.requireLocalNetwork) askForLocalNetwork(check)
            else classifyHostname(check)
        }
    }

    private fun askForLocalNetwork(check: GatewayCheck) {
        requestPermissionForAlias("localNetwork", check.invoke, "localNetworkResult")
    }

    @RequiresApi(29)
    private fun classifyHostname(check: GatewayCheck) {
        val name = Uri.parse(check.args.url).host?.trim('[', ']')
        if (name.isNullOrEmpty()) { probeOrOpen(check); return }
        if (InetAddresses.isNumericAddress(name)) { probeOrOpen(check); return }
        // A public-looking hostname may have a private address on the phone's DNS.
        // An unavailable DNS server must not keep saved downloads behind setup.
        val signal = CancellationSignal()
        resolution = signal
        fun classified(isLocal: Boolean) {
            if (pending !== check || resolution !== signal) return
            cancelResolution()
            if (isLocal) askForLocalNetwork(check) else probeOrOpen(check)
        }
        val timeout = Runnable { classified(false) }
        resolutionTimeout = timeout
        ui.postDelayed(timeout, 1500)
        runCatching {
            DnsResolver.getInstance().query(null, name, DnsResolver.FLAG_EMPTY, ContextCompat.getMainExecutor(host), signal,
                object : DnsResolver.Callback<List<InetAddress>> {
                    override fun onAnswer(answer: List<InetAddress>, rcode: Int) = classified(rcode == 0 && answer.any(::isLocalAddress))
                    override fun onError(error: DnsResolver.DnsException) = classified(false)
                })
        }.onFailure { classified(false) }
    }

    private fun isLocalAddress(address: InetAddress): Boolean {
        if (address.isSiteLocalAddress || address.isLinkLocalAddress) return true
        val bytes = address.address
        val first = bytes[0].toInt() and 255
        return if (address is Inet6Address) (first and 254) == 252
        else first == 100 && (bytes[1].toInt() and 255) in 64..127
    }

    private fun probeOrOpen(check: GatewayCheck) {
        // A saved gateway can serve its cached shell before a network round trip.
        if (check.args.open && check.args.resumeSaved) {
            finish(check, null)
            return
        }
        Thread({
            val failure = runCatching { check.probe.checkMusicDeckGateway(check.args.url) }
                .getOrElse { "Could not check your MusicDeck gateway." }
            host.runOnUiThread { finish(check, failure) }
        }, "MusicDeck gateway probe").start()
    }

    private fun cancelPending() {
        val check = pending ?: return
        pending = null
        cancelResolution()
        check.probe.cancel()
        check.invoke.reject("Gateway check cancelled.")
    }

    private fun cancelResolution() {
        resolutionTimeout?.let(ui::removeCallbacks)
        resolutionTimeout = null
        val signal = resolution
        resolution = null
        signal?.cancel()
    }

    @Command
    fun cancelServerConnection(invoke: Invoke) {
        val requestId = invoke.parseArgs(CancelArgs::class.java).requestId
        host.runOnUiThread {
            if (pending?.args?.requestId == requestId) {
                cancelPending()
            } else {
                // Cancellation can reach the plugin before the matching check command.
                cancelled.add(requestId)
                if (cancelled.size > 64) cancelled.remove(cancelled.first())
            }
            invoke.resolve()
        }
    }

    private fun finish(check: GatewayCheck, failure: String?) {
        if (pending !== check) return
        pending = null
        val args = check.args
        val invoke = check.invoke
        if (host.isDestroyed || host.isFinishing) {
            invoke.reject("Gateway check cancelled.")
            return
        }
        if (failure != null) {
            invoke.reject(failure)
            return
        }
        try {
            if (args.open) ServerActivity.openGateway(host, Uri.parse(args.url), args.resumeSaved)
            invoke.resolve()
        } catch (error: RuntimeException) {
            invoke.reject(error.message ?: "Could not open your MusicDeck gateway.")
        }
    }

    @Command
    fun openReleases(invoke: Invoke) {
        host.runOnUiThread {
            val page = Uri.parse(ANDROID_RELEASES_URL)
            try {
                host.startActivity(Intent(Intent.ACTION_VIEW, page))
                invoke.resolve()
            } catch (_: ActivityNotFoundException) {
                invoke.reject("Open github.com/UserPhase/MusicDeck/releases in a browser to check for an Android APK.")
            }
        }
    }
}
