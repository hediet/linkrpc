plugins {
    alias(libs.plugins.kotlin.jvm)
}

dependencies {
    api(project(":linkrpc-core"))

    testImplementation(libs.junit.jupiter)
    testRuntimeOnly(libs.junit.platform.launcher)
}
