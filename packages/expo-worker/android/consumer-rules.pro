# Class names identify the worker's requested Expo modules and autolinked RN packages.
-keepnames class * extends expo.modules.kotlin.modules.Module
-keepnames class * implements com.facebook.react.ReactPackage
-keep class com.facebook.react.PackageList {
    public <init>(android.app.Application);
    public java.util.ArrayList getPackages();
}
