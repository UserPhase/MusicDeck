package app.musicdeck.android

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/** Route launcher and media-card taps without clearing the gateway above singleTask MainActivity. */
class LaunchActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (ServerActivity.openActiveGateway(this)) {
            (application as MusicDeckApplication).checkForUpdates()
        } else {
            startActivity(Intent(this, MainActivity::class.java)
                .setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER))
        }
        finish()
    }
}
