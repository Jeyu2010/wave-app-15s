export type IntrinsicCalibrationSample = {
  timeSec: number;
  width: number;
  height: number;
  fx: number;
  fy: number;
  cx: number;
  cy: number;
};

export type SynchronizedMotionSample = {
  timeSec: number;
  gravityX: number;
  gravityY: number;
  gravityZ: number;
  quaternionX?: number;
  quaternionY?: number;
  quaternionZ?: number;
  quaternionW?: number;
};

export type ParsedCaptureSidecar = {
  timingSource?: "capture-host-clock";
  intrinsicSource?: "sample-buffer-matrix" | "unavailable";
  distortionCorrected?: boolean;
  videoDurationSec?: number;
  calibration: IntrinsicCalibrationSample[];
  motion: SynchronizedMotionSample[];
};

export type CameraIntrinsics = {
  fx: number;
  fy: number;
  cx: number;
  cy: number;
};

export type CameraOrientation = {
  roll: number;
  pitchDown: number;
};

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function asPositiveNumber(value: unknown): number | undefined {
  return finiteNumber(value) && value > 0 ? value : undefined;
}

/**
 * Reads the versioned native capture sidecar defensively. Invalid individual
 * samples are dropped so a partially written optional diagnostic file cannot
 * prevent an otherwise valid video from using legacy calibration fallbacks.
 */
export function parseCaptureSidecar(value: unknown): ParsedCaptureSidecar {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { calibration: [], motion: [] };
  }
  const raw = value as Record<string, unknown>;
  const calibration = Array.isArray(raw.calibration)
    ? raw.calibration
        .map((sample): IntrinsicCalibrationSample | null => {
          if (!sample || typeof sample !== "object") return null;
          const entry = sample as Record<string, unknown>;
          const width = asPositiveNumber(entry.width);
          const height = asPositiveNumber(entry.height);
          const fx = asPositiveNumber(entry.fx);
          const fy = asPositiveNumber(entry.fy);
          if (
            !finiteNumber(entry.timeSec) ||
            width === undefined ||
            height === undefined ||
            fx === undefined ||
            fy === undefined ||
            !finiteNumber(entry.cx) ||
            !finiteNumber(entry.cy)
          ) {
            return null;
          }
          return {
            timeSec: entry.timeSec,
            width,
            height,
            fx,
            fy,
            cx: entry.cx,
            cy: entry.cy,
          };
        })
        .filter(
          (sample): sample is IntrinsicCalibrationSample => sample !== null
        )
        .sort((a, b) => a.timeSec - b.timeSec)
    : [];
  const motion = Array.isArray(raw.motion)
    ? raw.motion
        .map((sample): SynchronizedMotionSample | null => {
          if (!sample || typeof sample !== "object") return null;
          const entry = sample as Record<string, unknown>;
          if (
            !finiteNumber(entry.timeSec) ||
            !finiteNumber(entry.gravityX) ||
            !finiteNumber(entry.gravityY) ||
            !finiteNumber(entry.gravityZ)
          ) {
            return null;
          }
          return {
            timeSec: entry.timeSec,
            gravityX: entry.gravityX,
            gravityY: entry.gravityY,
            gravityZ: entry.gravityZ,
            quaternionX: finiteNumber(entry.quaternionX)
              ? entry.quaternionX
              : undefined,
            quaternionY: finiteNumber(entry.quaternionY)
              ? entry.quaternionY
              : undefined,
            quaternionZ: finiteNumber(entry.quaternionZ)
              ? entry.quaternionZ
              : undefined,
            quaternionW: finiteNumber(entry.quaternionW)
              ? entry.quaternionW
              : undefined,
          };
        })
        .filter(
          (sample): sample is SynchronizedMotionSample => sample !== null
        )
        .sort((a, b) => a.timeSec - b.timeSec)
    : [];

  return {
    timingSource:
      raw.timingSource === "capture-host-clock"
        ? "capture-host-clock"
        : undefined,
    intrinsicSource:
      raw.intrinsicSource === "sample-buffer-matrix" ||
      raw.intrinsicSource === "unavailable"
        ? raw.intrinsicSource
        : undefined,
    distortionCorrected:
      typeof raw.distortionCorrected === "boolean"
        ? raw.distortionCorrected
        : undefined,
    videoDurationSec: asPositiveNumber(raw.videoDurationSec),
    calibration,
    motion,
  };
}

function closestTimedSample<T extends { timeSec: number }>(
  samples: T[],
  timeSec: number
): T | undefined {
  if (samples.length === 0) return undefined;
  let lo = 0;
  let hi = samples.length - 1;
  if (timeSec <= samples[lo].timeSec) return samples[lo];
  if (timeSec >= samples[hi].timeSec) return samples[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].timeSec <= timeSec) lo = mid;
    else hi = mid;
  }
  return timeSec - samples[lo].timeSec <= samples[hi].timeSec - timeSec
    ? samples[lo]
    : samples[hi];
}

/** Maps sample-buffer intrinsics into the extracted thumbnail coordinates. */
export function cameraIntrinsicsAt(
  samples: IntrinsicCalibrationSample[],
  timeSec: number,
  imageWidth: number,
  imageHeight: number
): CameraIntrinsics | undefined {
  if (!(imageWidth > 0) || !(imageHeight > 0)) return undefined;
  const sample = closestTimedSample(samples, timeSec);
  if (!sample) return undefined;

  const imageRatio = imageWidth / imageHeight;
  const directError = Math.abs(imageRatio - sample.width / sample.height);
  const rotatedError = Math.abs(imageRatio - sample.height / sample.width);
  if (rotatedError + 1e-6 < directError) {
    const scaleX = imageWidth / sample.height;
    const scaleY = imageHeight / sample.width;
    return {
      fx: sample.fy * scaleX,
      fy: sample.fx * scaleY,
      cx: (sample.height - sample.cy) * scaleX,
      cy: sample.cx * scaleY,
    };
  }

  const scaleX = imageWidth / sample.width;
  const scaleY = imageHeight / sample.height;
  return {
    fx: sample.fx * scaleX,
    fy: sample.fy * scaleY,
    cx: sample.cx * scaleX,
    cy: sample.cy * scaleY,
  };
}

/**
 * Interpolates gravity, then derives angles. Interpolating the vector avoids
 * angle-wrap jumps at ±π and keeps sensor time on the video capture clock.
 */
export function synchronizedOrientationAt(
  samples: SynchronizedMotionSample[],
  timeSec: number
): CameraOrientation {
  if (samples.length === 0) return { roll: 0, pitchDown: 0 };
  let lo = 0;
  let hi = samples.length - 1;
  if (timeSec <= samples[lo].timeSec) hi = lo;
  else if (timeSec >= samples[hi].timeSec) lo = hi;
  else {
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].timeSec <= timeSec) lo = mid;
      else hi = mid;
    }
  }
  const a = samples[lo];
  const b = samples[hi];
  const fraction =
    lo === hi
      ? 0
      : (timeSec - a.timeSec) / Math.max(1e-9, b.timeSec - a.timeSec);
  let gx = a.gravityX + fraction * (b.gravityX - a.gravityX);
  let gy = a.gravityY + fraction * (b.gravityY - a.gravityY);
  let gz = a.gravityZ + fraction * (b.gravityZ - a.gravityZ);
  const magnitude = Math.hypot(gx, gy, gz);
  if (!(magnitude > 1e-9)) return { roll: 0, pitchDown: 0 };
  gx /= magnitude;
  gy /= magnitude;
  gz /= magnitude;
  // Core Motion uses device +y toward the top of a portrait iPhone and +z
  // out through its screen. The back-camera image uses +y down and +z into
  // the scene, so both of those axes reverse. These Euler angles match the
  // rotations in reconstructBallWorldPosition exactly.
  const cameraGravityX = gx;
  const cameraGravityY = -gy;
  const cameraGravityZ = -gz;
  return {
    roll: Math.atan2(-cameraGravityX, cameraGravityY),
    pitchDown: Math.atan2(
      cameraGravityZ,
      Math.hypot(cameraGravityX, cameraGravityY)
    ),
  };
}
