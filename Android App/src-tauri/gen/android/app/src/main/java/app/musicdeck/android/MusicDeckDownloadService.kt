package app.musicdeck.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Keeps the Android process unfrozen and network-accessible while the WebView
 * finishes user-initiated offline downloads in the background.
 */
class MusicDeckDownloadService : Service() {
    companion object {
        private const val CHANNEL_ID = "musicdeck_downloads"
        private const val CHANNEL_NAME = "Offline downloads"
        private const val NOTIFICATION_ID = 4201
        private const val ACTION_UPDATE = "app.musicdeck.android.DOWNLOAD_UPDATE"
        private const val ACTION_STOP = "app.musicdeck.android.DOWNLOAD_STOP"
        private const val WAKE_LOCK_TIMEOUT_MS = 15L * 60L * 1000L
        private const val WATCHDOG_TIMEOUT_MS = 3L * 60L * 1000L

        private var activeService: MusicDeckDownloadService? = null
        private var startRequested = false
        private var currentGateway: Uri? = null
        private var currentProgress: AndroidDownloadProgress? = null
        private var timeoutListener: (() -> Unit)? = null

        internal fun activeGateway(): Uri? =
            if (currentProgress?.active == true) currentGateway else null

        internal fun update(
            context: Context,
            gateway: Uri,
            progress: AndroidDownloadProgress,
            onTimeout: (() -> Unit)? = null,
        ): Boolean {
            if (!progress.active) {
                stop(context)
                return false
            }
            currentGateway = gateway
            currentProgress = progress
            timeoutListener = onTimeout
            val service = activeService
            if (service != null) {
                service.applyProgress(progress)
                return true
            }
            if (startRequested) return true
            val appContext = context.applicationContext
            startRequested = true
            val started = runCatching {
                ContextCompat.startForegroundService(
                    appContext,
                    Intent(appContext, MusicDeckDownloadService::class.java).setAction(ACTION_UPDATE),
                )
            }.isSuccess
            if (!started) {
                startRequested = false
                currentGateway = null
                currentProgress = null
                timeoutListener = null
            }
            return started
        }

        internal fun stop(context: Context) {
            startRequested = false
            currentGateway = null
            currentProgress = null
            timeoutListener = null
            activeService?.stopDownloadForeground()
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private var wakeLock: PowerManager.WakeLock? = null
    private var foregroundStarted = false
    private val watchdog = Runnable { handleTimeout() }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        activeService = this
        wakeLock = getSystemService(PowerManager::class.java)?.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "MusicDeck:OfflineDownloads",
        )?.apply { setReferenceCounted(false) }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startRequested = false
        val progress = currentProgress?.takeIf { it.active }
        if (intent?.action == ACTION_STOP || progress == null) {
            // Acknowledge startForegroundService() even if downloads finished before creation.
            if (!foregroundStarted) {
                promoteForeground(AndroidDownloadProgress(active = false))
            }
            stopDownloadForeground()
            return START_NOT_STICKY
        }
        applyProgress(progress)
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        handleTimeout()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        if (currentProgress?.active != true) {
            stopDownloadForeground()
        }
    }

    private fun promoteForeground(progress: AndroidDownloadProgress) {
        ensureNotificationChannel()
        ServiceCompat.startForeground(
            this,
            NOTIFICATION_ID,
            buildNotification(progress),
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
        )
        foregroundStarted = true
    }

    private fun applyProgress(progress: AndroidDownloadProgress) {
        runCatching { wakeLock?.acquire(WAKE_LOCK_TIMEOUT_MS) }
        main.removeCallbacks(watchdog)
        main.postDelayed(watchdog, WATCHDOG_TIMEOUT_MS)
        if (!foregroundStarted) {
            promoteForeground(progress)
        } else {
            runCatching {
                getSystemService(NotificationManager::class.java)
                    ?.notify(NOTIFICATION_ID, buildNotification(progress))
            }
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getSystemService(NotificationManager::class.java)?.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_LOW),
            )
        }
    }

    private fun buildNotification(progress: AndroidDownloadProgress): Notification {
        val content = AndroidDownloadNotificationFormatter.format(progress)
        val launch = Intent(this, LaunchActivity::class.java)
            .setAction(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)
        val activity = PendingIntent.getActivity(
            this,
            1,
            launch,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(content.title)
            .setContentText(content.text)
            .setContentIntent(activity)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .setSilent(true)
            .setProgress(100, content.progressPercent ?: 0, content.indeterminate)
            .build()
    }

    private fun handleTimeout() {
        val callback = timeoutListener
        currentGateway = null
        currentProgress = null
        timeoutListener = null
        stopDownloadForeground()
        callback?.invoke()
    }

    private fun stopDownloadForeground() {
        main.removeCallbacks(watchdog)
        runCatching {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        }
        if (foregroundStarted) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            foregroundStarted = false
        }
        stopSelf()
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        runCatching {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        }
        wakeLock = null
        if (activeService === this) {
            activeService = null
            startRequested = false
        }
        super.onDestroy()
    }
}
