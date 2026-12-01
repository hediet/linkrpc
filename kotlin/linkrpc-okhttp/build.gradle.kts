plugins {
    alias(libs.plugins.kotlin.jvm)
}

dependencies {
    api(project(":linkrpc-core"))
    api(libs.okhttp)

    testImplementation(libs.junit.jupiter)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
    testRuntimeOnly(libs.junit.platform.launcher)
}
