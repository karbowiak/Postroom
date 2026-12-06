package io.github.karbowiak.postroom;

import java.net.URI;
import java.util.concurrent.TimeUnit;

public final class AndroidUpdatePolicyTest {
    public static void main(String[] args) {
        validRedirectsAndReleaseUrls();
        rejectUntrustedRedirects();
        cacheReleaseChecksAndHonorRateLimits();
    }

    private static void validRedirectsAndReleaseUrls() {
        URI release = AndroidUpdatePolicy.download("v1.2.3");
        URI app = AndroidUpdatePolicy.download("app-v1.2.3");
        require(release.toString().equals(
            "https://github.com/karbowiak/Postroom/releases/download/v1.2.3/postroom-android.apk"));
        require(app.toString().equals(
            "https://github.com/karbowiak/Postroom/releases/download/app-v1.2.3/postroom-android.apk"));
        require(AndroidUpdatePolicy.MANIFEST.toString().equals(
            "https://github.com/karbowiak/Postroom/releases/download/app-latest/latest.json"));
        require(AndroidUpdatePolicy.version("v1.2.3").equals("1.2.3"));
        require(AndroidUpdatePolicy.version("app-v1.2.3").equals("1.2.3"));
        for (String location : new String[] {
            "https://objects.githubusercontent.com/github-production-release-asset-2e65be/123/asset?sig=example",
            "https://release-assets.githubusercontent.com/github-production-release-asset/1440859970/7ed95415-4c26-4de5-ab78-5d4c96ae57a2?sig=example"
        }) {
            require(AndroidUpdatePolicy.redirect(release, location).toString().equals(location));
            require(AndroidUpdatePolicy.redirect(app, location).toString().equals(location));
            require(AndroidUpdatePolicy.redirect(AndroidUpdatePolicy.MANIFEST, location).toString().equals(location));
        }
        rejected(() -> AndroidUpdatePolicy.download("v1.2.3-rc.1"));
        rejected(() -> AndroidUpdatePolicy.download("app-v1.2.3-rc.1"));
        rejected(() -> AndroidUpdatePolicy.download("app-latest"));
        rejected(() -> AndroidUpdatePolicy.download("v1.2.3/../../other"));
    }

    private static void rejectUntrustedRedirects() {
        URI release = AndroidUpdatePolicy.download("v1.2.3");
        String path = "/github-production-release-asset-2e65be/123/asset";
        String host = "release-assets.githubusercontent.com";
        for (String location : new String[] {
            "http://" + host + path,
            "https://" + host + ".example.test" + path,
            "https://example.test@" + host + path,
            "https://" + host + ":8443" + path,
            "https://" + host + "/other/asset",
            "https://" + host + path + "/../../other",
            "https://github.com/other/project/releases/download/v1.2.3/postroom-android.apk"
        }) {
            rejected(() -> AndroidUpdatePolicy.redirect(release, location));
        }
        rejected(() -> AndroidUpdatePolicy.redirect(URI.create("https://github.com/other/project"),
            "https://" + host + path));
        URI firstHop = AndroidUpdatePolicy.redirect(release, "https://" + host + path);
        rejected(() -> AndroidUpdatePolicy.redirect(firstHop, "https://objects.githubusercontent.com" + path));
    }

    private static void cacheReleaseChecksAndHonorRateLimits() {
        long now = 1_800_000_000_000L;
        long interval = TimeUnit.HOURS.toMillis(3);
        long next = AndroidUpdatePolicy.nextCheckAt(now, null, null);
        require(AndroidUpdatePolicy.checkIsDue(now, 0));
        require(next == now + interval);
        require(!AndroidUpdatePolicy.checkIsDue(now + interval - 1, next));
        require(AndroidUpdatePolicy.checkIsDue(now + interval, next));
        require(AndroidUpdatePolicy.nextCheckAt(now, "60", null) == next);
        require(AndroidUpdatePolicy.nextCheckAt(now, "14400", null) == now + TimeUnit.HOURS.toMillis(4));
        require(AndroidUpdatePolicy.nextCheckAt(now, "invalid", "1800018000") == now + TimeUnit.HOURS.toMillis(5));
    }

    private static void rejected(Runnable action) {
        try {
            action.run();
        } catch (IllegalArgumentException expected) {
            return;
        }
        throw new AssertionError("Expected the release policy to reject the URL.");
    }

    private static void require(boolean condition) {
        if (!condition) throw new AssertionError("The Android update policy differed from the expected result.");
    }
}
