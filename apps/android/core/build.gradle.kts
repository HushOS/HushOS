plugins {
    alias(libs.plugins.android.library)
}

/*
 * The Rust crates: UniFFI Kotlin bindings (com.hushos.core and com.hushos.client) over the one library that holds both,
 * libhushos_native.so, built by scripts/build-core.sh.
 */
android {
    namespace = "com.hushos.core"
    compileSdk { version = release(37) { minorApiLevel = 2 } }
    defaultConfig { minSdk = 29 }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }
}

dependencies {
    implementation("${libs.jna.get()}@aar")
}
