import groovy.json.JsonSlurper
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

// Use the checked-in Tauri version for CLI and direct Gradle builds alike.
val tauriConfigText = providers.fileContents(rootProject.layout.projectDirectory.file("../../tauri.conf.json")).asText.get()
val tauriConfig = JsonSlurper().parseText(tauriConfigText) as Map<*, *>
val appVersion = tauriConfig["version"] as String
val versionParts = requireNotNull(Regex("(\\d+)\\.(\\d+)\\.(\\d+)(?:-preview)?").matchEntire(appVersion)) {
    "Set a numeric Android version or a -preview version in tauri.conf.json."
}.groupValues.drop(1).map(String::toLong)
val androidBundleConfig = (tauriConfig["bundle"] as? Map<*, *>)?.get("android") as? Map<*, *>
val appVersionCode = (androidBundleConfig?.get("versionCode") as? Number)?.toLong()
    ?: (versionParts[0] * 1_000_000 + versionParts[1] * 1_000 + versionParts[2])
require(appVersionCode in 1L..2_100_000_000L) { "Android versionCode is outside the supported range." }

val releaseSigningInputs = listOf("KEYSTORE", "STORE_PASSWORD", "KEY_ALIAS", "KEY_PASSWORD")
    .associateWith { providers.environmentVariable("MUSICDECK_ANDROID_$it").orNull?.takeIf { value -> value.isNotBlank() } }
val signRelease = releaseSigningInputs.values.any { it != null }
if (signRelease) {
    val missing = releaseSigningInputs.filterValues { it == null }.keys
    require(missing.isEmpty()) { "Missing Android release signing settings: ${missing.joinToString { "MUSICDECK_ANDROID_$it" }}" }
}

android {
    compileSdk = 37
    ndkVersion = "29.0.13846066"
    namespace = "app.musicdeck.android"
    defaultConfig {
        applicationId = "app.musicdeck.android"
        minSdk = 24
        targetSdk = 37
        versionCode = appVersionCode.toInt()
        versionName = appVersion
    }
    if (signRelease) {
        signingConfigs.create("musicdeckRelease") {
            storeFile = file(releaseSigningInputs.getValue("KEYSTORE")!!)
            storePassword = releaseSigningInputs.getValue("STORE_PASSWORD")
            keyAlias = releaseSigningInputs.getValue("KEY_ALIAS")
            keyPassword = releaseSigningInputs.getValue("KEY_PASSWORD")
        }
    }
    buildTypes {
        getByName("debug") {
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            if (signRelease) signingConfig = signingConfigs.getByName("musicdeckRelease")
            optimization {
               enable = true
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**", "proguard-rules.pro")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    val media3Version = "1.10.1"
    implementation("androidx.media3:media3-exoplayer:$media3Version")
    implementation("androidx.media3:media3-session:$media3Version")
    implementation("androidx.media3:media3-datasource-okhttp:$media3Version")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))
