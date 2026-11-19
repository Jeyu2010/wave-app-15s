export type WorldTrackingFrame = {
  timeSec: number;
  x: number;
  y: number;
  pixelDiameter: number;
  verticalM: number;
  horizontalDistanceM: number;
  lateralM: number;
  relativeRangeUncertainty: number;
  circularity?: number;
  circleResidualPx?: number;
};

export type StationaryFilterResult<T> = {
  frames: T[];
  rejectedFrames: number;
  physicalSpeedLimitMps: number;
  diameterSpeedLimitPerSec: number;
};

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}
function robustUpperLimit(values: number[], floor: number): number {
  if (values.length === 0) return floor;
  const center = median(values);
  const mad = median(values.map((value) => Math.abs(value - center)));
  return Math.max(floor, center + 4 * 1.4826 * Math.max(0.001, mad));
}

/**
 * Removes throwing, retrieval, splash, and unreliable-circle frames from one
 * hold. It intentionally has no required displacement and no requirement that
 * the whole scheduled hold be present; later period checks decide whether the
 * remaining timestamps contain enough clean cycles.
 */
export function filterCleanStationaryFrames<T extends WorldTrackingFrame>(
  frames: T[],
  options?: {
    maximumGapSec?: number;
    exclusionRadiusSec?: number;
    minimumPhysicalSpeedLimitMps?: number;
    minimumDiameterSpeedLimitPerSec?: number;
    /**
     * The section's fixed PXD2. When given it replaces each frame's own
     * detected diameter, which shrinks whenever a wave covers part of the
     * ball and would otherwise make that frame look like a lurch.
     */
    referenceDiameterPx?: number;
  }
): StationaryFilterResult<T> {
  if (frames.length < 2) {
    return {
      frames: frames.slice(),
      rejectedFrames: 0,
      physicalSpeedLimitMps: options?.minimumPhysicalSpeedLimitMps ?? 1.5,
      diameterSpeedLimitPerSec:
        options?.minimumDiameterSpeedLimitPerSec ?? 4,
    };
  }
  const maximumGapSec = options?.maximumGapSec ?? 0.75;
  const referenceDiameterPx =
    options?.referenceDiameterPx !== undefined &&
    options.referenceDiameterPx > 0
      ? options.referenceDiameterPx
      : undefined;
  const diameterOf = (frame: T) => referenceDiameterPx ?? frame.pixelDiameter;
  const exclusionRadiusSec = options?.exclusionRadiusSec ?? 0.35;
  const speeds: { physical: number; diameters: number }[] = [];
  for (let index = 1; index < frames.length; index++) {
    const previous = frames[index - 1];
    const current = frames[index];
    const dt = current.timeSec - previous.timeSec;
    if (!(dt > 0) || dt > maximumGapSec) {
      speeds.push({ physical: Infinity, diameters: Infinity });
      continue;
    }
    speeds.push({
      physical:
        Math.hypot(
          current.verticalM - previous.verticalM,
          current.horizontalDistanceM - previous.horizontalDistanceM,
          current.lateralM - previous.lateralM
        ) / dt,
      diameters:
        Math.hypot(current.x - previous.x, current.y - previous.y) /
        Math.max(1, (diameterOf(current) + diameterOf(previous)) / 2) /
        dt,
    });
  }
  const physicalSpeedLimitMps = robustUpperLimit(
    speeds.map((speed) => speed.physical).filter(Number.isFinite),
    options?.minimumPhysicalSpeedLimitMps ?? 1.5
  );
  const diameterSpeedLimitPerSec = robustUpperLimit(
    speeds.map((speed) => speed.diameters).filter(Number.isFinite),
    options?.minimumDiameterSpeedLimitPerSec ?? 4
  );
  const unstableTimes: number[] = [];
  speeds.forEach((speed, index) => {
    if (
      speed.physical > physicalSpeedLimitMps ||
      speed.diameters > diameterSpeedLimitPerSec
    ) {
      unstableTimes.push(frames[index].timeSec, frames[index + 1].timeSec);
    }
  });

  const clean = frames.filter((frame) => {
    const nearMovement = unstableTimes.some(
      (timeSec) => Math.abs(frame.timeSec - timeSec) <= exclusionRadiusSec
    );
    const poorCircle =
      frame.relativeRangeUncertainty > 0.2 ||
      (Number.isFinite(frame.circularity) && frame.circularity! < 0.18) ||
      (Number.isFinite(frame.circleResidualPx) &&
        frame.circleResidualPx! > diameterOf(frame) * 0.35);
    return !nearMovement && !poorCircle;
  });
  return {
    frames: clean,
    rejectedFrames: frames.length - clean.length,
    physicalSpeedLimitMps,
    diameterSpeedLimitPerSec,
  };
}
