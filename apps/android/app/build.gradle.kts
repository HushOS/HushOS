import groovy.json.JsonSlurper
import java.net.URI
import java.util.Properties
import org.gradle.api.tasks.testing.logging.TestExceptionFormat
import org.gradle.api.tasks.testing.logging.TestLogEvent

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

/*
 * The server a build type talks to, and the links it answers: one origin, so the app never
 * calls its own server's links "another server". -PdefaultOrigin=https://drive.example.org
 * points a self-hosted build at its own server; only https links are verified, through
 * that server's /.well-known/assetlinks.json.
 */
fun serves(type: com.android.build.api.dsl.ApplicationBuildType, fallback: String) {
    val origin = ((project.findProperty("defaultOrigin") as String?) ?: fallback).trimEnd('/')
    val uri = URI(origin)
    type.buildConfigField("String", "DEFAULT_ORIGIN", "\"$origin\"")
    // The host the app's links are verified for: the only one it can use a passkey or security key for (data/account/Passkeys.kt).
    type.buildConfigField("String", "LINK_HOST", "\"${uri.host}\"")
    type.manifestPlaceholders["appLinkScheme"] = uri.scheme
    type.manifestPlaceholders["appLinkHost"] = uri.host
    type.manifestPlaceholders["appLinkVerify"] = (uri.scheme == "https").toString()
}

/*
 * The upload key that signs what goes to Google Play, from apps/android/keystore.properties
 * (never committed) or the HUSHOS_UPLOAD_* environment variables; docs/release/signing.md has
 * the steps. Without a keystore and its password, release builds stay signed with the debug key
 * so a shrunk build still installs on a phone for testing; Play refuses a debug-signed bundle,
 * and scripts/bundle-release.sh refuses to produce one.
 */
val uploadKey: Map<String, String>? = run {
    val file = rootProject.file("keystore.properties")
    val properties = Properties()
    if (file.isFile) file.inputStream().use { properties.load(it) }
    fun value(key: String, variable: String): String? =
        properties.getProperty(key) ?: providers.environmentVariable(variable).orNull
    val storeFile = value("storeFile", "HUSHOS_UPLOAD_STORE_FILE") ?: return@run null
    // No password (a debug build, say): stay on the debug key rather than fail every task.
    val storePassword = value("storePassword", "HUSHOS_UPLOAD_STORE_PASSWORD") ?: return@run null
    mapOf(
        "storeFile" to storeFile,
        "storePassword" to storePassword,
        "keyAlias" to (value("keyAlias", "HUSHOS_UPLOAD_KEY_ALIAS") ?: "upload"),
        "keyPassword" to (value("keyPassword", "HUSHOS_UPLOAD_KEY_PASSWORD") ?: storePassword),
    )
}

/*
 * Firebase Cloud Messaging, for phone notifications (docs/devices-design.md 13). The Firebase app's project id,
 * app id, API key and sender id are configuration, not secrets (Google's own google-services.json carries them in the
 * clear), but they name HushOS's Firebase project, so they come from Gradle properties rather than the repository:
 * -Phushos.firebase.projectId=… (or ~/.gradle/gradle.properties, or HUSHOS_FIREBASE_PROJECT_ID and so on). A build
 * without all four has no phone notifications, and nothing of Firebase runs.
 */
fun firebase(name: String, variable: String): String =
    ((project.findProperty("hushos.firebase.$name") as String?) ?: providers.environmentVariable(variable).orNull ?: "").trim()

val firebaseOptions = mapOf(
    "FIREBASE_PROJECT_ID" to firebase("projectId", "HUSHOS_FIREBASE_PROJECT_ID"),
    "FIREBASE_APP_ID" to firebase("appId", "HUSHOS_FIREBASE_APP_ID"),
    "FIREBASE_API_KEY" to firebase("apiKey", "HUSHOS_FIREBASE_API_KEY"),
    "FIREBASE_SENDER_ID" to firebase("senderId", "HUSHOS_FIREBASE_SENDER_ID"),
)
val firebaseMissing: List<String> = firebaseOptions.filterValues { it.isEmpty() }.keys.map {
    "hushos.firebase." + it.removePrefix("FIREBASE_").lowercase().split('_')
        .mapIndexed { i, part -> if (i == 0) part else part.replaceFirstChar(Char::uppercase) }.joinToString("")
}
val firebaseRefusal = "A release build needs phone notifications: set ${firebaseMissing.joinToString(", ")} " +
    "(Gradle properties, or the HUSHOS_FIREBASE_* variables; docs/push-relay.md, Setting it up)."

/*
 * Release builds go to people, so one without Firebase fails: at configuration when a release task is asked for by name
 * (before anything compiles), and by `requireFirebase` ahead of the release tasks for any other way in. Debug builds stay
 * push-less without it.
 */
val askedForRelease = gradle.startParameter.taskNames.any { it.substringAfterLast(':') in setOf("assembleRelease", "bundleRelease") }
if (askedForRelease && firebaseMissing.isNotEmpty()) throw GradleException(firebaseRefusal)
val requireFirebase = tasks.register("requireFirebase") {
    val missing = firebaseMissing
    val refusal = firebaseRefusal
    doLast { if (missing.isNotEmpty()) throw GradleException(refusal) }
}
tasks.matching { it.name == "preReleaseBuild" }.configureEach { dependsOn(requireFirebase) }

/*
 * The build number (versionCode): -PbuildNumber, which scripts/bundle-release.sh takes from
 * scripts/build-number.sh (the commit count on main, which only grows), or the same count here
 * for builds that pass nothing, such as Android Studio's. A checkout without git history says 1.
 */
val buildNumber: Int = (project.findProperty("buildNumber") as String?)?.toInt()
    ?: runCatching {
        providers.exec { commandLine("git", "rev-list", "--count", "HEAD") }
            .standardOutput.asText.get().trim().toInt()
    }.getOrDefault(1)

android {
    namespace = "com.hushos.app"
    // 37.2: Compose 1.13 compiles only against Android 37.1 or later. targetSdk is what changes behaviour.
    compileSdk { version = release(37) { minorApiLevel = 2 } }
    // The NDK the Rust core is built with (scripts/build-core.sh and CI read this line): AGP strips the packaged native
    // libraries and extracts their symbols with it. Without one it packages them unstripped and extracts nothing.
    ndkVersion = "30.0.16248370"

    defaultConfig {
        applicationId = "com.hushos.app"
        minSdk = 30
        targetSdk = 36
        versionCode = buildNumber
        // The product version (the root package.json): the release pull request sets it.
        versionName = "1.16.0" // x-release-please-version
        for ((field, value) in firebaseOptions) buildConfigField("String", field, "\"${value.replace("\"", "")}\"")
        // Read by check-bundle.sh: a bundle for Play must carry notifications.
        manifestPlaceholders["pushConfigured"] = (firebaseMissing.isEmpty()).toString()
        // The test APK's runner (src/androidTest): no part of the app's own build.
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        if (uploadKey != null) {
            create("upload") {
                storeFile = rootProject.file(uploadKey.getValue("storeFile"))
                storePassword = uploadKey.getValue("storePassword")
                keyAlias = uploadKey.getValue("keyAlias")
                keyPassword = uploadKey.getValue("keyPassword")
            }
        }
    }

    buildTypes {
        // Debug talks to the dev server (`adb reverse tcp:5173 tcp:5173` makes localhost reach it,
        // on the emulator and on a phone over USB); release talks to production.
        debug { serves(this, "http://localhost:5173") }
        release {
            serves(this, "https://hushos.com")
            // The Rust core's symbol table goes into the bundle's BUNDLE-METADATA, for Play to symbolicate native crashes;
            // the libraries the app ships are stripped of it (they don't grow). FULL would need DWARF the core isn't built with.
            ndk { debugSymbolLevel = "SYMBOL_TABLE" }
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.getByName(if (uploadKey != null) "upload" else "debug")
        }
    }

    // JNA ships x86 and mips loaders too; phones and the emulator are arm64 and x86_64.
    packaging {
        jniLibs.excludes += listOf("**/x86/**", "**/mips/**", "**/mips64/**", "**/armeabi/**", "**/armeabi-v7a/**")
        resources.excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }

    // The Alpine tokens (com.hushos.tokens), generated by `bun run tokens` from packages/tokens.
    // Read in place, not copied, so regenerating them updates the app.
    sourceSets.getByName("main").kotlin.srcDir("../../../packages/tokens/generated")
    // The image fixtures (e2e/fixtures/images: convert/ for conversion, edit/ for the image editor), read in place by the
    // device tests as "convert/<name>" and "edit/<name>".
    sourceSets.getByName("androidTest").assets.srcDir("../../../e2e/fixtures/images")
}

dependencies {
    implementation(project(":core"))
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.navigation.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons)
    // Foldables and large screens: the bar, rail or wide rail by window size, Info beside the list, and the fold's posture.
    implementation(libs.androidx.compose.material3.navigation.suite)
    implementation(libs.androidx.compose.material3.adaptive)
    implementation(libs.androidx.compose.material3.adaptive.layout)
    implementation(libs.androidx.compose.material3.adaptive.navigation)
    implementation(libs.androidx.window)
    // Dialog and sheet state kept in memory across a fold or a resize, never written to the saved-state bundle.
    implementation(libs.androidx.compose.runtime.retain)
    implementation(libs.androidx.security.crypto)
    implementation(libs.androidx.documentfile)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.coil.compose)
    implementation(libs.androidx.work.runtime)
    // QR codes for links (encoding only): the same address as Copy link, drawn for a camera.
    implementation(libs.zxing.core)
    // Scanning a recovery kit's code: CameraX frames, decoded by ZXing on the phone.
    // Privacy policy and terms open in a Custom Tab.
    implementation(libs.androidx.browser)
    // Passkeys and security keys as the second step: the system's own sheet, through Credential Manager.
    implementation(libs.androidx.credentials)
    implementation(libs.androidx.credentials.play.services.auth)
    implementation(libs.androidx.camera.camera2)
    implementation(libs.androidx.camera.lifecycle)
    implementation(libs.androidx.camera.view)
    // Plays a video from the bytes the app opens (VideoPlaying). Its own screen parts are left out: the controls are ours.
    implementation(libs.androidx.media3.exoplayer)
    // Scan document: Google's scanner, run by Play services on the phone (edges, cleanup, pages), handing back a PDF.
    implementation(libs.mlkit.document.scanner)
    // Phone notifications: FCM data messages only, set up from BuildConfig (PushTokens), no Google Services plugin.
    implementation(libs.firebase.messaging)
    // getToken's Task, which firebase-messaging needs at run time only.
    implementation(libs.play.services.tasks)
    // The Markdown viewer: CommonMark and GitHub's tables, task lists, strikethrough and autolinks, as the web parses them.
    implementation(libs.commonmark)
    implementation(libs.commonmark.tables)
    implementation(libs.commonmark.tasks)
    implementation(libs.commonmark.strikethrough)
    implementation(libs.commonmark.autolink)
    testImplementation(libs.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.androidx.test.ext.junit)
    // JVM tests open real envelopes: JNA's desktop jar loads the core built for this machine.
    testImplementation(libs.jna)
    // android.jar's org.json is stubs that throw on the JVM; settings tests edit real JSON.
    testImplementation(libs.org.json)
    // Vault against a fake server on loopback (VaultAttributesTest): a real Context for its files, SQLite mirror and preferences.
    testImplementation(libs.robolectric)
    // The transfer workers run whole in JVM tests (UploadWorkerTest): WorkManager's test executor and drivers.
    testImplementation(libs.androidx.work.testing)
}

/*
 * The Rust core for this machine, for JVM unit tests that seal and open real envelopes
 * (restored-version sizes, for one). Built by cargo next to the phone libraries.
 */
val repoRoot: File = rootProject.projectDir.parentFile.parentFile
val hostCore = tasks.register<Exec>("hostCore") {
    workingDir = repoRoot
    commandLine("cargo", "build", "-q", "-p", "hushos-native", "--release")
}
/*
 * The phone libraries in :core must be there and built with the NDK pinned above: AGP strips them and extracts their
 * symbols with that one. scripts/build-core.sh writes the NDK it used beside them (jniLibs/.ndk); a pin change alone
 * leaves the old libraries (or ones built before the stamp) in place, so packaging stops and says to rebuild them.
 * Both ABIs the app ships must be there (build-core.sh builds them together): one missing is the core not built.
 * -PcoreAbis=arm64-v8a asks for that one alone, for CI's debug build, which goes on no phone. Only the debug variant's
 * own check reads it: every other packaging, however it was asked for, needs both.
 */
fun checkCore(name: String, abis: List<String>) = tasks.register(name) {
    val pinned = android.ndkVersion
    val libraries = File(repoRoot, "apps/android/core/src/main/jniLibs")
    val stamp = File(libraries, ".ndk")
    doLast {
        val missing = abis.filter { !File(libraries, "$it/libhushos_native.so").isFile }
        if (missing.isNotEmpty()) {
            throw GradleException("The core's libraries aren't built (${missing.joinToString()}). Build them: bun run core:android")
        }
        val built = stamp.takeIf { it.isFile }?.readText()?.trim()
        if (built != pinned) {
            val made = if (built == null) "with no NDK recorded" else "with NDK $built"
            throw GradleException(
                "The core's libraries were built $made, not the pinned $pinned. Rebuild them: bun run core:android",
            )
        }
    }
}
val shippedAbis = listOf("arm64-v8a", "x86_64")
val coreNdk = checkCore("checkCoreNdk", shippedAbis)
val debugCoreNdk = checkCore("checkDebugCoreNdk", (project.findProperty("coreAbis") as String?)?.split(',') ?: shippedAbis)
tasks.matching { it.name.startsWith("merge") && it.name.endsWith("NativeLibs") }.configureEach {
    dependsOn(if (name.startsWith("mergeDebug")) debugCoreNdk else coreNdk)
}
tasks.withType<Test>().configureEach {
    dependsOn(hostCore)
    // One JVM at a time unless asked for more (-PtestForks): each takes a core and a gigabyte or two. CI's parts
    // (-PtestPart, below) are a task for each of theirs instead.
    maxParallelForks = (project.findProperty("testForks") as String?)?.toInt()?.takeIf { project.findProperty("testPart") == null } ?: 1
    // Why a test failed in the build's own output, not only in the HTML report: the message and the trace.
    testLogging {
        events(TestLogEvent.FAILED)
        exceptionFormat = TestExceptionFormat.FULL
    }
    systemProperty("jna.library.path", File(repoRoot, "target/release").path)
    // The JVM's HttpURLConnection has no PATCH (Android's has): FamilyFixture.allowPatch adds it to the test JVM only,
    // so route 18's role changes run in unit tests as on a phone.
    jvmArgs("--add-opens=java.base/java.net=ALL-UNNAMED")
    // The JDK's HttpServer (FakeDrive) writes an answer's headers and body apart. On Linux the second then waits up to
    // 40 ms for the first's acknowledgement, on every request, unless the server may send small pieces at once.
    systemProperty("sun.net.httpserver.nodelay", "true")
    // A temp folder of the tests' own, emptied before each run: the machine's is shared with everything else, and a test
    // that looks for plaintext the app left behind (SaveResultTest) reads what is in it.
    val temp = layout.buildDirectory.dir("tmp/test-jvm/$name").get().asFile
    systemProperty("java.io.tmpdir", temp.path)
    doFirst {
        temp.deleteRecursively()
        temp.mkdirs()
    }
}

/*
 * Tests that implement the core's foreign traits (ObjectSource, ToolClock, any later one) live in
 * the test package com.hushos.app.foreign, and run in a JVM of their own. UniFFI keeps one callback
 * table per process, set by whichever class loader loaded the bindings last, and Robolectric loads
 * them again in its sandbox: in the shared test JVM a callback could reach the other loader's
 * objects (seen as garbled answers and a watchdog that never fired). `testDebugUnitTest` runs
 * everything else and then `testDebugForeignTraits`, which can also run alone. Asked for some tests only
 * (`--tests`), it runs those and no others: the whole of the second task took longer than they did. That task forks a
 * JVM per test class: a Robolectric class there (FamilyArchivesTest) loads the bindings in its
 * sandbox, and beside a plain JUnit class in one JVM it would take the callbacks from it.
 *
 * A test that keeps a file on the phone reads it back through the core, so it belongs there too: those named below stay
 * where they are and only run there. Left out, one passes alone and fails in the full run ("may be damaged"). So does a test
 * whose large videos the core reads (BackupRunTest): what the core is done with is then let go of in the other loader's table,
 * and the videos fill the heap. And AppLockTest, a Robolectric test that would run before every plain one: it changes whose
 * table stands for all that come after it.
 */
afterEvaluate {
    val foreign = listOf("com.hushos.app.foreign.*") + listOf(
        "data.account.AppLockTest", "data.photos.BackupRunTest",
        "data.families.FamilyKeepsTest", "data.families.FamilySyncTest", "data.vault.DamagedItemTest", "data.vault.SessionEndTest", "files.ProviderFamiliesTest", "ui.drive.DriveViewModelTest", "ui.drive.SharesListedTest",
        "ui.families.FamiliesModelRacesTest"
    ).map { "com.hushos.app.$it" }
    val unit = tasks.named<Test>("testDebugUnitTest")
    val foreignTraits = tasks.register<Test>("testDebugForeignTraits") {
        description = "Tests that implement the core's foreign traits, in a JVM of their own."
        group = "verification"
        testClassesDirs = unit.get().testClassesDirs
        classpath = unit.get().classpath
        foreign.forEach(filter::includeTestsMatching)
        forkEvery = 1
        // The Android plugin gives this to its own test task only; Robolectric's file descriptors need it.
        jvmArgs("--add-opens=java.base/java.io=ALL-UNNAMED")
    }
    val asked = gradle.startParameter.taskNames
    val some = asked.any { it.startsWith("--tests") }
    // Beside other filters, one for such a class would be passed over without a word, and the run looks green.
    val there = foreign.flatMap { its -> if (its.endsWith(".*")) file("src/test/kotlin/${its.dropLast(2).replace('.', '/')}").list().orEmpty().map { it.removeSuffix(".kt") } else listOf(its.substringAfterLast('.')) }
    var task = ""
    asked.forEachIndexed { at, word ->
        val filter = if (word.startsWith("--tests=")) word.substringAfter('=') else if (word == "--tests") asked.getOrNull(at + 1).orEmpty() else ""
        if (asked.getOrNull(at - 1) != "--tests" && !word.startsWith("-")) task = word.substringAfterLast(':')
        if (task == "testDebugUnitTest") filter.split('.').map { it.trim('*') }.firstOrNull(there::contains)?.let { throw GradleException("$it runs in :app:testDebugForeignTraits") }
    }
    unit.configure {
        foreign.forEach(filter::excludeTestsMatching)
        if (!some) finalizedBy(foreignTraits)
    }

    /*
     * CI's machines share the suite (`android` in ci.yml): `:app:testDebugPart -PtestPart=<part> -PtestForks=<n>` runs one
     * machine's part of it, in n JVMs side by side. Of two parts the second always takes what the first doesn't name, so
     * every class is in exactly one. Within a part Gradle would deal the classes out in turn, whatever they take, and one
     * JVM got the four longest: they are shared by the seconds in test-seconds.json instead, each in a task of its own.
     * All but one of these tasks name their classes, and the one with the least to do runs all the others don't name. So
     * the times decide only how long it takes: a class they leave out runs there, and one that is gone is passed over.
     * After adding or splitting a large class, refresh them (scripts/android-seconds.ts says how).
     */
    (project.findProperty("testPart") as String?)?.let { name ->
        class Part(val isForeign: Boolean, val includes: List<String>, val excludes: List<String>) {
            fun has(test: String) = (includes.isEmpty() || includes.any { test.fits(it) }) && excludes.none { test.fits(it) }
            private fun String.fits(pattern: String) = if (pattern.endsWith(".*")) startsWith(pattern.dropLast(1)) else this == pattern
        }
        val families = listOf("com.hushos.app.data.families.*", "com.hushos.app.ui.families.*")
        val large = listOf("data.photos.BackupRunTest", "files.ProviderFamiliesTest", "ui.drive.DriveViewModelTest").map { "com.hushos.app.$it" }
        val parts = mapOf(
            "families" to Part(false, families, foreign),
            "others" to Part(false, emptyList(), foreign + families),
            "foreign-large" to Part(true, large, emptyList()),
            "foreign-others" to Part(true, foreign, large),
        )
        val part = parts[name] ?: throw GradleException("-PtestPart is one of ${parts.keys.joinToString()}, not $name")
        val measured = file("test-seconds.json").takeIf { it.isFile }?.let { JsonSlurper().parseText(it.readText()) as Map<*, *> }.orEmpty()
            .map { (test, seconds) -> test as String to (seconds as Number).toDouble() }
            .filter { (test) -> part.has(test) }
            .sortedWith(compareBy({ -it.second }, { it.first }))
        val shares = List((project.findProperty("testForks") as String?)?.toInt() ?: 1) { mutableListOf<Pair<String, Double>>() }
        for (test in measured) shares.minBy { share -> share.sumOf { it.second } }.add(test)
        val rest = shares.minBy { share -> share.sumOf { it.second } }
        val named = (shares - listOf(rest)).filter { it.isNotEmpty() }.map { share -> share.map { it.first } }
        fun share(number: Int, includes: List<String>, excludes: List<String>) = tasks.register<Test>("testDebugPart$number") {
            testClassesDirs = unit.get().testClassesDirs
            classpath = unit.get().classpath
            jvmArgs("--add-opens=java.base/java.io=ALL-UNNAMED")
            if (part.isForeign) forkEvery = 1
            includes.forEach(filter::includeTestsMatching)
            excludes.forEach(filter::excludeTestsMatching)
            filter.isFailOnNoMatchingTests = false
        }
        val all = listOf(share(0, part.includes, part.excludes + named.flatten())) +
            named.mapIndexed { index, tests -> share(index + 1, tests, emptyList()) }
        tasks.register("testDebugPart") {
            description = "One CI machine's part of the unit tests (-PtestPart)."
            group = "verification"
            dependsOn(all)
        }
    }
}
