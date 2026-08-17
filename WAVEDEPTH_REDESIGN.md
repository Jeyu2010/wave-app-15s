# WaveDepth Measurement Pipeline Redesign

PURPOSE OF THIS FILE

This file is the complete target specification for the new WaveDepth
measurement pipeline.

IMPORTANT:

- Read this entire file before making changes.
- Do NOT implement all 19 steps at once.
- I will tell you which implementation phase to work on.
- Only modify code required for the current phase.
- Understand later phases before designing earlier ones.
- Reuse existing working WaveDepth code whenever possible.
- Do not create a second implementation of functionality that already exists.
- Do not rewrite working camera geometry, detector, signal-processing,
  or depth-solving code unless the specification requires it.
- Do not silently change constants or rules written in this specification.
- If the existing architecture conflicts with this specification,
  explain the conflict before changing the design.
- Preserve the current depth/shoaling solver unless one of these steps
  explicitly requires changing it. This redesign primarily changes how the
  measurements supplied to the existing physics pipeline are obtained.

==================================================
COMPLETE 19-STEP TARGET DESIGN
==================================================
1. Registration (Circling1): the user circles the ball and enters its real diameter RD1. Build a full ball appearance profile from the selected circle, not only one average color. Store C1 = average ball color, B1 = average brightness, H1 = a 36-bin hue histogram, the saturation range, the brightness/value range, and normalized red/green/blue statistics. Use approximately the inner 92% of the selected circle for the foreground profile so surrounding water/background contaminates it less. Also sample a ring outside the circle (approximately 1.18–1.75 times the selected radius) to store the local surrounding-background color profile. Keep all of this Circling1 information even if most of it is not actively used yet; RD1 is required for the physical scale.

2. Recording: use the same rear camera/lens for the whole measurement. The user may choose a camera zoom between 1x and 2x before recording, but the camera zoom must stay fixed once recording begins. Disable video/digital stabilization and, when possible, lock exposure, white balance, and focus. Record the video plus the camera intrinsics/focal-length metadata and phone roll/pitch needed later. The recording is divided into anchor/gap and analysis periods: 0–5, 5–30, 30–35, 35–60, 60–65, 65–90, 90–95, 95–120, 120–125, and 125–150 s. Force-stop the recording at 150 s.

3. Only complete 25-second analysis sections are used. The Circling2 anchor frames are at 5, 35, 65, 95, and 125 s, corresponding to analysis windows 5–30, 35–60, 65–90, 95–120, and 125–150 s. If the video ends before a section is complete, ignore that incomplete section.

4. After recording, show the user the anchor image for every complete section in chronological order. For one complete section, show the 5 s frame. For two complete sections, show 5 s and 35 s. For three, show 5 s, 35 s, and 65 s, and continue the same pattern up to 125 s. The user performs Circling2 once on each anchor image.

5. Circling2 can have pinch/display zoom for easier selection up to 10 times, but this zoom must be visual only. P2 and PXD2 must always be converted back to the original recorded-video pixel coordinate system before they are stored, so zooming the Circling2 view never changes the calculation.

6. From each Circling2 selection store PXD2 = ball pixel diameter in original-video pixels and P2 = ball center in original-video coordinates. Also build a full ball appearance profile from the selected circle: C2 = average ball color, B2 = average brightness, H2 = a 36-bin hue histogram, saturation range, brightness/value range, and normalized red/green/blue statistics. Use approximately the inner 92% of the selected circle for the foreground profile so surrounding water contaminates it less. Also sample a ring outside the circle (approximately 1.18–1.75 times the selected radius) to store the local surrounding-background color profile. These ranges/statistics define the allowed variation for later matching. PXD2 and this Circling2 profile stay fixed for that entire section.

7. Ball tracking: analyze the section at 20 samples per second. The anchor frame gives the first known center. For the next frame, search inside a circular region of radius 3*PXD2 centered on the most recent valid ball center. Identify possible ball pixels/blobs using the full Circling2 appearance profile: hue-histogram similarity to H2, saturation and brightness/value range agreement, normalized RGB similarity, average color C2 and brightness B2, and separation from the stored surrounding-background profile. These properties do not need to match perfectly; combine them as evidence so moderate lighting changes are allowed without accepting obviously different colors.

8. For every candidate blob, fit a circle and score the candidate using color similarity, brightness similarity, distance from the previous valid center, circularity/shape quality, and similarity of its fitted diameter to PXD2. If the best candidate is smaller than 0.5*PXD2, larger than a broad upper limit such as 2*PXD2, or otherwise has poor evidence, repeat the search in a larger radius of 4*PXD2 and look for a better candidate. Expanding the search area is meant to find another candidate; it does not make the original small blob larger. If no acceptable candidate is found, discard that frame.

9. After every successful detection, use that fitted center as the center of the search region for the next frame. If a frame is missed, continue from the last valid center rather than returning to the original P2. PXD2 itself stays fixed for the entire section. When the next section begins, replace PXD2, P2, and the entire Circling2 appearance profile (C2, B2, H2, saturation/value ranges, normalized RGB statistics, and background profile) with the values measured from that section’s new Circling2 anchor.

10. Keep the real video timestamp of every accepted center. If frames are discarded, do not renumber the remaining samples as if they were still perfectly consecutive 0.05 s samples. The sine/cosine fit should use the actual timestamps of the accepted detections.

11. Ball period and amplitude: use the tracked x(t) and y(t) centers together with the fixed phone roll/pitch to project image motion onto the direction corresponding to real vertical motion. Call this one-dimensional vertical image signal q(t). Fit q(t) with q(t) = C + D*t + a*sin(2*pi*f*t) + b*cos(2*pi*f*t). The linear term D*t allows slow drift. The fitted pixel semi-amplitude is Apx = sqrt(a^2+b^2), and the period is T = 1/f. Convert the pixel amplitude to an approximate physical amplitude using Am ≈ Apx*(RD1/PXD2), with the phone-orientation/camera-geometry correction applied consistently. Do not send raw pixel amplitude directly into the depth equation.

12. Distance: for each section, estimate the camera-to-ball range from RD1, PXD2, and the camera focal information for the locked recording zoom. With camera intrinsics, use the sphere/angular-size geometry; for small angles the familiar approximation is range ≈ f_px*RD1/PXD2. PXD2 and RD1 by themselves are not enough to produce an absolute distance without focal information. In this simplified method, roll/pitch are mainly used for the amplitude/vertical-motion correction rather than for defining the reported range.

13. Keep the physical camera fixed during the recording and use the same camera/lens and zoom used for the measurement setup. Digital stabilization must also remain off because electronic cropping or frame shifting can create apparent ball motion even when the phone is physically still. Exposure should be locked because the water-period method depends on brightness changes.

14. Keep the entire Circling1 appearance profile for now even if it is not used in the normal section tracker. RD1 is actively used. The Circling1 profile includes C1, B1, the 36-bin hue histogram H1, saturation and brightness/value ranges, normalized RGB statistics, and the surrounding-background color profile. This full profile can later be used as a backup sanity check, reacquisition reference, or comparison against each section’s Circling2 profile.

15. The ball does not have to become closer to or farther from the camera between sections. However, if the purpose is to estimate different water depths from shoaling, each depth section must correspond to a physically different water-depth location along the wave path. If the ball remains at the exact same physical water location, a later change in amplitude may simply be a change in the incoming waves and should not automatically be interpreted as a different depth. Camera range and water depth are different quantities.

16. Water-image period: for each section, create one square/rectangular ROI whose width is 1/5 of the full frame width and whose center is the Circling2 anchor position P2. Keep this ROI fixed in image coordinates for the entire 25-second section; do not move it with the tracked ball. Divide the ROI into a 2x2 grid. Mask out the tracked ball and a small margin around it before measuring the water. For each grid cell, record a local baseline water color and brightness at the anchor frame, then create a brightness time series during the section while monitoring whether the chromatic color remains reasonably stable. Do not require the water to be “blue” because real water can appear blue, green, gray, brown, dark, or strongly reflective. Also show the grids on the screen when recording

17. After getting the period from 4 grid boxes and the ball average the 5 numbers but give more weight to the signals that were strong. but only after rejecting obviously incompatible/harmonic period estimates

18. get rid of all the error and warnings that the data is unsafe
19.  Update the result page to account to my method, getting all the values that were collected for each section. 

==================================================
GLOBAL RULE FOR EVERY PHASE
==================================================

Never continue automatically into the next phase.

At the end of each phase:

STOP.

Tell me:

WHAT CHANGED
WHAT WAS REUSED
WHAT WAS NOT CHANGED
TEST RESULTS
WHAT I SHOULD TEST MANUALLY
WHAT THE NEXT PHASE WILL DO

Wait for my next instruction.
