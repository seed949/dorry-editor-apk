pluginManagement {
    repositories {
        google()
        // Mirror Maven Central milik Google — repo.maven.apache.org sering
        // melempar 429 (Too Many Requests) dari IP runner GitHub Actions.
        // Mirror ditaruh sebelum mavenCentral supaya dipakai duluan.
        maven { url = uri("https://maven-central.storage-download.googleapis.com/maven2") }
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        maven { url = uri("https://maven-central.storage-download.googleapis.com/maven2") }
        mavenCentral()
    }
}
rootProject.name = "dorry-editor"
include(":app")
