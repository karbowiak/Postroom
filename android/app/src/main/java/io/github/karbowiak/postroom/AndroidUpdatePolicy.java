package io.github.karbowiak.postroom;

import java.net.URI;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

final class AndroidUpdatePolicy {
    private static final String RELEASE_DOWNLOAD = "https://github.com/karbowiak/Postroom/releases/download/";
    static final URI MANIFEST = URI.create(RELEASE_DOWNLOAD + "app-latest/latest.json");
    private static final String APK = "/postroom-android.apk";
    private static final Pattern TAG = Pattern.compile("(?:app-)?v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)");
    private static final Pattern APK_URL =
        Pattern.compile(Pattern.quote(RELEASE_DOWNLOAD) + TAG.pattern() + Pattern.quote(APK));
    private static final Pattern ASSET_PATH =
        Pattern.compile("/github-production-release-asset(?:-[a-z0-9]+)?/[0-9]+/[a-zA-Z0-9-]+");
    private static final long CHECK_INTERVAL = TimeUnit.HOURS.toMillis(3);

    static URI download(String tag) {
        version(tag);
        return URI.create(RELEASE_DOWNLOAD + tag + APK);
    }

    static String version(String tag) {
        if (tag == null || tag.length() > (tag.startsWith("app-") ? 133 : 129) || !TAG.matcher(tag).matches()) {
            throw new IllegalArgumentException("Invalid Android release tag.");
        }
        return tag.substring(tag.indexOf('v') + 1);
    }

    static URI redirect(URI origin, String location) {
        // A single redirect from the exact Postroom asset URL can move to GitHub's asset service.
        if ((!MANIFEST.equals(origin) && !APK_URL.matcher(origin.toString()).matches()) || location == null) {
            throw new IllegalArgumentException("Unexpected release asset redirect.");
        }
        URI target = origin.resolve(location);
        String host = target.getHost();
        if ("https".equals(target.getScheme())
            && ("objects.githubusercontent.com".equals(host) || "release-assets.githubusercontent.com".equals(host))
            && target.getRawUserInfo() == null
            && (target.getPort() == -1 || target.getPort() == 443) && target.getRawFragment() == null
            && ASSET_PATH.matcher(target.getRawPath()).matches()) {
            return target;
        }
        throw new IllegalArgumentException("This release asset URL is not allowed.");
    }

    static boolean checkIsDue(long now, long nextCheckAt) {
        return now >= nextCheckAt;
    }

    static long nextCheckAt(long now, String retryAfter, String reset) {
        long retryAt = now + TimeUnit.SECONDS.toMillis(seconds(retryAfter));
        long resetAt = TimeUnit.SECONDS.toMillis(seconds(reset));
        return Math.max(now + CHECK_INTERVAL, Math.max(retryAt, resetAt));
    }

    private static long seconds(String value) {
        if (value == null || !value.matches("[0-9]{1,10}")) return 0;
        return Long.parseLong(value);
    }
}
