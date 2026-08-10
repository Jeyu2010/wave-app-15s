export const MIN_RECORDING_ZOOM_FACTOR = 1;
export const MAX_RECORDING_ZOOM_FACTOR = 2;
export const RECORDING_ZOOM_FACTOR_STEP = 0.25;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function zoomFactorForNormalized(
  normalizedZoom: number,
  maximumZoomFactor: number
): number {
  if (!Number.isFinite(maximumZoomFactor) || maximumZoomFactor <= 1) return 1;
  const normalized = Number.isFinite(normalizedZoom)
    ? clamp(normalizedZoom, 0, 1)
    : 0;
  return Math.pow(maximumZoomFactor, normalized);
}

export function normalizedZoomForFactor(
  requestedZoomFactor: number,
  maximumZoomFactor: number
): number {
  if (!Number.isFinite(maximumZoomFactor) || maximumZoomFactor <= 1) return 0;
  const requested = Number.isFinite(requestedZoomFactor)
    ? clamp(requestedZoomFactor, 1, maximumZoomFactor)
    : 1;
  return clamp(Math.log(requested) / Math.log(maximumZoomFactor), 0, 1);
}

export function selectableMaximumZoomFactor(
  deviceMaximumZoomFactor: number
): number {
  if (!Number.isFinite(deviceMaximumZoomFactor)) return 1;
  return clamp(
    deviceMaximumZoomFactor,
    MIN_RECORDING_ZOOM_FACTOR,
    MAX_RECORDING_ZOOM_FACTOR
  );
}

export function applyZoomToFocalLength(
  baseFocalPx: number,
  zoomFactor: number
): number {
  const safeZoom = Number.isFinite(zoomFactor) && zoomFactor >= 1 ? zoomFactor : 1;
  return baseFocalPx * safeZoom;
}
