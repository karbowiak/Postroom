#!/bin/sh
# Compiles the app's Java (src/): the UnifiedPush receiver and the secure store, into push.jar, which
# Cargo.toml lists for the Android package. Needs a JDK and the Android SDK's platform 35
# (ANDROID_HOME). The release workflow runs it before `nsh package --target android`; run it too
# before an Android build of your own.
set -eu
cd "$(dirname "$0")"
android_jar="${ANDROID_HOME:?set ANDROID_HOME to the Android SDK}/platforms/android-35/android.jar"
rm -rf classes push.jar
javac --release 11 -Xlint:all -Werror -classpath "$android_jar" -d classes \
  src/io/github/karbowiak/postroom/push/*.java src/io/github/karbowiak/postroom/secure/*.java
jar cf push.jar -C classes .
rm -rf classes
echo "wrote $(pwd)/push.jar"
