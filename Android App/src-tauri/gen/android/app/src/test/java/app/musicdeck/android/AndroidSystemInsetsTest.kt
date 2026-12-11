package app.musicdeck.android

import org.junit.Assert.*
import org.junit.Test

class AndroidSystemInsetsTest {
    @Test
    fun convertsThreeButtonNavigationAndDisplayCutoutPixelsToCssPixels() {
        val portrait = AndroidSystemInsets.fromPixels(
            topPx = 108,
            rightPx = 0,
            bottomPx = 144,
            leftPx = 0,
            density = 3.0f,
        )
        assertEquals(AndroidSystemInsets(top = 36, right = 0, bottom = 48, left = 0), portrait)

        // Rounds up fractional dp so the bottom bar never clips by a subpixel.
        val fractional = AndroidSystemInsets.fromPixels(
            topPx = 72,
            rightPx = 0,
            bottomPx = 127,
            leftPx = 0,
            density = 2.625f,
        )
        assertEquals(28, fractional.top)
        assertEquals(49, fractional.bottom)
    }

    @Test
    fun handlesLandscapeSideNavigationBarsAndInvalidDensitySafely() {
        val landscape = AndroidSystemInsets.fromPixels(
            topPx = 72,
            rightPx = 144,
            bottomPx = 0,
            leftPx = 84,
            density = 3.0f,
        )
        assertEquals(AndroidSystemInsets(top = 24, right = 48, bottom = 0, left = 28), landscape)

        val fallback = AndroidSystemInsets.fromPixels(
            topPx = -10,
            rightPx = 0,
            bottomPx = 48,
            leftPx = 0,
            density = 0f,
        )
        assertEquals(AndroidSystemInsets(top = 0, right = 0, bottom = 48, left = 0), fallback)
    }

    @Test
    fun generatesCssCustomPropertyScriptForAllFourEdges() {
        val script = AndroidSystemInsets(top = 32, right = 0, bottom = 48, left = 0).cssUpdateScript()
        assertTrue(script.contains("setProperty('--android-inset-top', '32px')"))
        assertTrue(script.contains("setProperty('--android-inset-right', '0px')"))
        assertTrue(script.contains("setProperty('--android-inset-bottom', '48px')"))
        assertTrue(script.contains("setProperty('--android-inset-left', '0px')"))
        assertTrue(script.contains("setProperty('--android-inset-ime-bottom', '0px')"))
        assertTrue(script.contains("if (false) root.dataset.androidImeOpen = 'true'"))
    }

    @Test
    fun propagatesImeBottomInsetAndFlagsAndroidImeOpenState() {
        val imeOpen = AndroidSystemInsets.fromPixels(
            topPx = 108,
            rightPx = 0,
            bottomPx = 0,
            leftPx = 0,
            density = 3.0f,
            imeBottomPx = 900,
        )
        assertEquals(300, imeOpen.imeBottom)
        assertEquals(0, imeOpen.bottom)
        val script = imeOpen.cssUpdateScript()
        assertTrue(script.contains("setProperty('--android-inset-ime-bottom', '300px')"))
        assertTrue(script.contains("if (true) root.dataset.androidImeOpen = 'true'"))
    }
}
