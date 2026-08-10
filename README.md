# WaveDepth

WaveDepth is an iPhone app that estimates a nearshore depth profile from a
tracked floating ball and the surrounding water motion. Measurement analysis
runs on the device.

## Install

```bash
npm install
cd ios
pod install
```

The iOS project, Podfile, and Podfile lock are versioned. CocoaPods output,
Xcode build products, and local Xcode settings remain ignored.

## Run on iPhone

Open `ios/myapp.xcworkspace` in Xcode, select the `myapp` scheme and your
iPhone, then build and run. Use the workspace, not the `.xcodeproj`, because
the app uses CocoaPods. The first native build can take several minutes because
React Native is compiled from source for compatibility with current Xcode.

For command-line development:

```bash
npm run ios
```

## Verify

```bash
npm test -- --runInBand
npx tsc --noEmit
npm run lint
```
