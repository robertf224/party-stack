#!/bin/sh
set -e
out="${1:-temp/reader}"
bundle="$out/DaybreakReader.app"
mkdir -p "$bundle"
xcrun swiftc -parse-as-library ios/Reading.swift -o "$out/check"
vp exec vpx scripts/reader-fixture.ts "$bundle" "$out/check"
xcrun --sdk iphonesimulator swiftc -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
    -target "$(uname -m)-apple-ios17.0-simulator" -parse-as-library \
    ios/Reading.swift ios/ReaderShell.swift -o "$bundle/DaybreakReader"
cp ios/Info.plist "$bundle"
codesign --force --sign - --timestamp=none "$bundle"
printf 'App is ready at %s\n' "$bundle"
