package app.musicdeck.android

import kotlin.math.ceil

/**
 * Converts Android system bar / display cutout pixel insets into CSS pixels so
 * edge-to-edge WebViews reliably respect 3-button and gesture navigation bars.
 */
internal data class AndroidSystemInsets(
    val top: Int = 0,
    val right: Int = 0,
    val bottom: Int = 0,
    val left: Int = 0,
    val imeBottom: Int = 0,
) {
    companion object {
        fun fromPixels(
            topPx: Int,
            rightPx: Int,
            bottomPx: Int,
            leftPx: Int,
            density: Float,
            imeBottomPx: Int = 0,
        ): AndroidSystemInsets {
            val scale = if (density.isFinite() && density > 0f) density else 1f
            fun toCssPx(px: Int): Int =
                if (px <= 0) 0 else ceil(px / scale).toInt()
            return AndroidSystemInsets(
                top = toCssPx(topPx),
                right = toCssPx(rightPx),
                bottom = toCssPx(bottomPx),
                left = toCssPx(leftPx),
                imeBottom = toCssPx(imeBottomPx),
            )
        }
    }

    fun cssUpdateScript(): String = """
        (() => {
          const root = document.documentElement;
          if (!root) return;
          root.style.setProperty('--android-inset-top', '${top}px');
          root.style.setProperty('--android-inset-right', '${right}px');
          root.style.setProperty('--android-inset-bottom', '${bottom}px');
          root.style.setProperty('--android-inset-left', '${left}px');
          root.style.setProperty('--android-inset-ime-bottom', '${imeBottom}px');
          if (${imeBottom > 0}) root.dataset.androidImeOpen = 'true';
          else delete root.dataset.androidImeOpen;
        })()
    """.trimIndent()
}
