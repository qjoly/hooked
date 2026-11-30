plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

// The pre-release workflow passes a build number that grows with every commit
// (-Phooked.versionCode / -Phooked.versionName) and the keystore it signs with (HOOKED_KEYSTORE_FILE
// and HOOKED_KEYSTORE_PASSWORD). A local build passes none of them: it signs with the debug key and
// takes the commit count itself, so a build of main carries the pre-release's build number and is
// not offered an update. Without git (or history) it falls back to 2, a development build.
val buildNumber = providers.gradleProperty("hooked.versionCode").orNull?.toInt() ?: runCatching {
    providers.exec {
        commandLine("git", "rev-list", "--count", "HEAD")
        isIgnoreExitValue = true
    }.standardOutput.asText.get().trim().toIntOrNull()
}.getOrNull()
val buildName = providers.gradleProperty("hooked.versionName").orNull
val keystoreFile = providers.environmentVariable("HOOKED_KEYSTORE_FILE").orNull

android {
    namespace = "dev.qjoly.hooked"
    // Compose 1.13 (the BOM) needs the 37.1 platform; a plain `compileSdk = 37` means 37.0.
    compileSdk {
        version = release(37) {
            minorApiLevel = 1
        }
    }

    defaultConfig {
        applicationId = "dev.qjoly.hooked.android"
        minSdk = 26
        targetSdk = 36
        versionCode = buildNumber ?: 2
        versionName = buildName ?: "2.0"
    }

    signingConfigs {
        // Android only installs an update signed with the key of the installed app, so the
        // pre-release builds all need the same one (a secret of the repository, never committed).
        if (keystoreFile != null) {
            create("prerelease") {
                storeFile = file(keystoreFile)
                storePassword = providers.environmentVariable("HOOKED_KEYSTORE_PASSWORD").get()
                keyAlias = "hooked"
                keyPassword = storePassword
            }
        }
    }

    buildTypes {
        // Sideloaded, so the debug key is enough to sign it when no keystore is given.
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = signingConfigs.findByName("prerelease") ?: signingConfigs.getByName("debug")
        }
    }

    buildFeatures {
        compose = true
    }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2026.11.01"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended:1.7.8")
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.11.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.11.1")
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    implementation("com.mikepenz:multiplatform-markdown-renderer-m3:0.46.0")
    // The VT parser and screen model behind the terminal panel (Apache-2.0).
    // Pinned at 0.118.1: 0.118.3 changed the TerminalEmulator constructor and resize() (cell size in
    // pixels), which ui/terminal/Term.kt does not pass yet. Move both together.
    implementation("com.github.termux.termux-app:terminal-emulator:v0.118.1")
    testImplementation("junit:junit:4.13.2")
}
