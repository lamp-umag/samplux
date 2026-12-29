plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// Auto-sync the root zero-build web files into assets/www at build time (zero duplicate files in git!)
val syncWebAssets by tasks.registering(Copy::class) {
    from(rootProject.projectDir.parentFile) {
        include(
            "*.html",
            "sw.js",
            "css/**",
            "js/**",
            "surveys/**",
            "lab/**"
        )
    }
    into(layout.projectDirectory.dir("src/main/assets/www"))
}

tasks.named("preBuild") {
    dependsOn(syncWebAssets)
}

// CI (.github/workflows/android.yml) passes a growing build number and the lab's signing key.
// Locally neither is set: versionCode 1 and the machine's debug key, as before.
val ciVersionCode: Int? = System.getenv("SAMPLUX_VERSION_CODE")?.toIntOrNull()
val releaseKeystore: String? = System.getenv("SAMPLUX_KEYSTORE")?.takeIf { file(it).exists() }

android {
    namespace = "cl.umag.lamp.samplux"
    compileSdk = 35
    ndkVersion = "27.2.12479018"

    defaultConfig {
        applicationId = "cl.umag.lamp.samplux"
        minSdk = 26
        targetSdk = 35
        versionCode = ciVersionCode ?: 1
        versionName = "0.2.${ciVersionCode ?: 0}-lab"
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64") }
        externalNativeBuild {
            cmake {
                arguments += listOf("-DANDROID_STL=c++_shared", "-DCMAKE_BUILD_TYPE=Release")
                cppFlags += "-O3"
            }
        }
    }

    externalNativeBuild {
        cmake {
            path = file("../native/CMakeLists.txt")
            version = "3.22.1"
        }
    }

    buildFeatures {
        compose = true
        prefab = true
    }

    signingConfigs {
        // One stable key, so a new APK installs OVER the old one (keeping unsent cases on the device).
        if (releaseKeystore != null) {
            create("lab") {
                storeFile = file(releaseKeystore)
                storeType = "pkcs12"
                storePassword = System.getenv("SAMPLUX_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("SAMPLUX_KEY_ALIAS") ?: "samplux"
                keyPassword = System.getenv("SAMPLUX_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (releaseKeystore != null) signingConfigs.getByName("lab") else signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    packaging { resources.excludes += "/META-INF/{AL2.0,LGPL2.1}" }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2024.12.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("com.google.oboe:oboe:1.9.3")
}
