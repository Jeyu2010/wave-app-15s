# WaveDepth

WaveDepth is an iPhone app that estimates a nearshore water depth profile from
video of a floating ball. It tracks the ball and the water around it, measures
the waves, and works out how deep the water is at each spot. All analysis runs
on the device.

## Status

WaveDepth is a finished, working app: it covers the whole measurement, from
recording a video to reading the depths. It is also still growing, and I plan to
improve it a lot. See [What's next](#whats-next).

## What's in it now

- **Full measurement flow:** register the ball, record, mark the ball, and get a
  depth for every section.
- **Longer sections:** up to four sections of 55 seconds each, so each one
  catches several waves.
- **Help with circling the ball:** a live edge-fit meter and a "Snap to ball
  edge" button, because a circle that is slightly off changes the depth.
- **Steadier tracking:** the ball is still followed when a wave covers part of it.
- **Better scale:** each section uses the ball's average size over the whole
  section instead of a single frame.
- **Wave motion correction:** the wave's toward-and-away motion is removed from
  the measured height.
- **Seven languages,** plus a manual tab for typing in your own wave values.

## How to take a measurement

1. **Register the ball.** Circle it in a close-up photo and enter its real
   diameter, which sets the scale for everything else.
2. **Record.** Start with the ball where the waves first begin to rise, and hold
   the phone level and steady. Each cycle is 5 seconds to move the ball, then 55
   seconds of measuring with the ball held at that distance. Move it closer in
   each gap. Recording stops by itself at 4 minutes, after four sections; the
   minimum is one complete section (60 seconds).
3. **Mark the ball in each section.** Circle it on one frame per section. The
   edge-fit meter shows how well the circle matches, and "Snap to ball edge"
   fits it for you.
4. **Read the depth.** The app reports a depth for every complete section.

You can also type in the wave period and amplitudes by hand on the manual tab.

## How it works

1. **Track.** The ball is followed at 20 frames per second, including when a
   wave covers part of it.
2. **Measure the period.** The ball's motion and four patches of water around it
   are combined into one wave period per section.
3. **Measure the amplitude.** The ball's motion is projected onto true vertical
   using the phone's tilt, converted to metres from the ball's known size, and
   corrected for the wave's toward-and-away motion.
4. **Solve for depth.** Waves change height as the water gets shallower. The
   app compares each section's amplitude with the first section's and solves the
   shoaling equations for depth.

## Accuracy and limits

The analysis is tested against synthetic data with known depths. It has not yet
been validated against surveyed depths in the field, so treat results as
estimates and do not use them for navigation or safety decisions.

- The first section is the reference, so errors there affect every depth.
- A wrong ball circle or diameter changes the scale, and small amplitude errors
  become larger depth errors.
- The camera should face the incoming waves.

## What's next

- Test against surveyed depths at real beaches, and tune the app from the results.
- Make the analysis faster.
- Warn when a marked circle doesn't match the ball seen in the rest of the video.
- Make results more reliable in difficult light, foam, and choppy water.

## Project layout

| Path | Contents |
|---|---|
| `app/` | Screens: record, register, mark the ball, processing, results, manual |
| `lib/` | Tracking engine, signal analysis, and depth solver |
| `lib/__tests__/` | Unit tests and the synthetic end-to-end measurement test |
| `constants/measurement.ts` | Recording schedule |
| `ios/myapp/` | Native camera and timestamped video frame reader |
| `src/i18n/locales/` | App text in seven languages |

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
npx expo export --platform ios --output-dir /tmp/wavedepth-export
```

The simulator is not enough for a real measurement: the camera, lens data, and
motion sensors need an iPhone.
