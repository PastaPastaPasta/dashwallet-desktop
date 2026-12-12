import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "org.dash.wallet.device"
    compileSdk = 36

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.1")
    // The secure store's prompt (SecureStore.kt): BiometricPrompt with a CryptoObject.
    implementation("androidx.biometric:biometric:1.1.0")
    // Buy Dash providers open in a Custom Tab over the app (openInApp).
    implementation("androidx.browser:browser:1.8.0")
    implementation(project(":tauri-android"))
}
