export type BallCircleSelection = {
  x: number;
  y: number;
  radius: number;
};

export const MIN_BALL_CIRCLE_RADIUS_PX = 3;
/** Fine movement used by both iPhone circle editors, measured on screen. */
export const BALL_CIRCLE_NUDGE_DISPLAY_PX = 2;
/** Fine radius adjustment used by both circle editors, measured on screen. */
export const BALL_CIRCLE_RESIZE_DISPLAY_PX = 2;
export const MIN_BALL_CIRCLE_ZOOM = 1;
export const MAX_BALL_CIRCLE_ZOOM = 10;
/** Full-scale end of the size slider, as a ball diameter in image pixels. */
export const MAX_BALL_DIAMETER_PX = 3000;
export const BALL_CIRCLE_ZOOM_STEP = 1;

export type BallCircleViewportTransform = {
  scale: number;
  left: number;
  top: number;
  renderedWidth: number;
  renderedHeight: number;
};

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

export function clampBallCircleZoom(zoom: number): number {
  return clamp(
    Number.isFinite(zoom) ? zoom : MIN_BALL_CIRCLE_ZOOM,
    MIN_BALL_CIRCLE_ZOOM,
    MAX_BALL_CIRCLE_ZOOM
  );
}

export function stepBallCircleZoom(
  zoom: number,
  direction: -1 | 1
): number {
  return clampBallCircleZoom(zoom + direction * BALL_CIRCLE_ZOOM_STEP);
}

/**
 * Fits an original-resolution image into an editor viewport, then applies an
 * editor-only zoom around an original-image focus point. All returned values
 * are display coordinates; callers keep the circle in original pixels.
 */
export function ballCircleViewportTransform(
  imageWidth: number,
  imageHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  zoom: number,
  focusX: number,
  focusY: number
): BallCircleViewportTransform {
  const safeImageWidth = Math.max(1, imageWidth);
  const safeImageHeight = Math.max(1, imageHeight);
  const safeViewportWidth = Math.max(1, viewportWidth);
  const safeViewportHeight = Math.max(1, viewportHeight);
  const fittedScale = Math.min(
    safeViewportWidth / safeImageWidth,
    safeViewportHeight / safeImageHeight
  );
  const scale = fittedScale * clampBallCircleZoom(zoom);
  const renderedWidth = safeImageWidth * scale;
  const renderedHeight = safeImageHeight * scale;
  const safeFocusX = clamp(
    Number.isFinite(focusX) ? focusX : safeImageWidth / 2,
    0,
    safeImageWidth
  );
  const safeFocusY = clamp(
    Number.isFinite(focusY) ? focusY : safeImageHeight / 2,
    0,
    safeImageHeight
  );
  const left =
    renderedWidth <= safeViewportWidth
      ? (safeViewportWidth - renderedWidth) / 2
      : clamp(
          safeViewportWidth / 2 - safeFocusX * scale,
          safeViewportWidth - renderedWidth,
          0
        );
  const top =
    renderedHeight <= safeViewportHeight
      ? (safeViewportHeight - renderedHeight) / 2
      : clamp(
          safeViewportHeight / 2 - safeFocusY * scale,
          safeViewportHeight - renderedHeight,
          0
        );

  return { scale, left, top, renderedWidth, renderedHeight };
}

export function viewportPointToImagePoint(
  viewportX: number,
  viewportY: number,
  transform: BallCircleViewportTransform,
  imageWidth: number,
  imageHeight: number
): { x: number; y: number } | undefined {
  const x = (viewportX - transform.left) / transform.scale;
  const y = (viewportY - transform.top) / transform.scale;
  if (x < 0 || y < 0 || x > imageWidth || y > imageHeight) return undefined;
  return { x, y };
}

export function clampBallCircle(
  selection: BallCircleSelection,
  imageWidth: number,
  imageHeight: number
): BallCircleSelection {
  const safeWidth = Math.max(1, imageWidth);
  const safeHeight = Math.max(1, imageHeight);
  const maximumRadius = Math.max(
    0.5,
    Math.min(safeWidth, safeHeight) / 2
  );
  const minimumRadius = Math.min(
    MIN_BALL_CIRCLE_RADIUS_PX,
    maximumRadius
  );
  const radius = clamp(
    Number.isFinite(selection.radius) ? selection.radius : minimumRadius,
    minimumRadius,
    maximumRadius
  );
  return {
    x: clamp(
      Number.isFinite(selection.x) ? selection.x : safeWidth / 2,
      radius,
      safeWidth - radius
    ),
    y: clamp(
      Number.isFinite(selection.y) ? selection.y : safeHeight / 2,
      radius,
      safeHeight - radius
    ),
    radius,
  };
}

export function createInitialBallCircle(
  imageWidth: number,
  imageHeight: number
): BallCircleSelection {
  const safeWidth = Math.max(1, imageWidth);
  const safeHeight = Math.max(1, imageHeight);
  return clampBallCircle(
    {
      x: safeWidth / 2,
      y: safeHeight / 2,
      radius: Math.max(
        MIN_BALL_CIRCLE_RADIUS_PX,
        Math.min(safeWidth, safeHeight) * 0.18
      ),
    },
    safeWidth,
    safeHeight
  );
}

export function moveBallCircle(
  selection: BallCircleSelection,
  displayDeltaX: number,
  displayDeltaY: number,
  imageToDisplayScale: number,
  imageWidth: number,
  imageHeight: number
): BallCircleSelection {
  const scale =
    Number.isFinite(imageToDisplayScale) && imageToDisplayScale > 0
      ? imageToDisplayScale
      : 1;
  return clampBallCircle(
    {
      ...selection,
      x: selection.x + displayDeltaX / scale,
      y: selection.y + displayDeltaY / scale,
    },
    imageWidth,
    imageHeight
  );
}

/** Largest radius that still keeps the circle inside the image. */
function maximumRadiusAt(
  selection: BallCircleSelection,
  imageWidth: number,
  imageHeight: number
): number {
  return Math.max(
    MIN_BALL_CIRCLE_RADIUS_PX,
    Math.min(
      selection.x,
      imageWidth - selection.x,
      selection.y,
      imageHeight - selection.y
    )
  );
}

/**
 * Sets the radius outright, in image pixels. Used by the size slider, where
 * the knob position names a diameter rather than nudging the current one.
 */
export function setBallCircleRadius(
  selection: BallCircleSelection,
  radiusPx: number,
  imageWidth: number,
  imageHeight: number
): BallCircleSelection {
  const maximumAtCenter = maximumRadiusAt(selection, imageWidth, imageHeight);
  return {
    ...selection,
    radius: clamp(
      Number.isFinite(radiusPx) ? radiusPx : selection.radius,
      Math.min(MIN_BALL_CIRCLE_RADIUS_PX, maximumAtCenter),
      maximumAtCenter
    ),
  };
}

export function resizeBallCircle(
  selection: BallCircleSelection,
  displayRadiusDelta: number,
  imageToDisplayScale: number,
  imageWidth: number,
  imageHeight: number
): BallCircleSelection {
  const scale =
    Number.isFinite(imageToDisplayScale) && imageToDisplayScale > 0
      ? imageToDisplayScale
      : 1;
  return setBallCircleRadius(
    selection,
    selection.radius + displayRadiusDelta / scale,
    imageWidth,
    imageHeight
  );
}

/** Accepts both decimal-point and decimal-comma iPhone keyboards. */
export function parseBallDiameterMeters(value: string): number | undefined {
  const normalized = value.trim().replace(/\s+/g, "").replace(",", ".");
  if (!/^\d*(?:\.\d*)?$/.test(normalized)) return undefined;
  const diameter = Number(normalized);
  return Number.isFinite(diameter) && diameter > 0 ? diameter : undefined;
}

/** Edge-fit meter bands for the Circling2 circle, as shares of its outline. */
export const BALL_EDGE_FIT_GOOD = 0.8;
export const BALL_EDGE_FIT_FAIR = 0.5;

export type BallEdgeFitLevel = "good" | "fair" | "poor";

export function ballEdgeFitLevel(fraction: number): BallEdgeFitLevel {
  if (!Number.isFinite(fraction)) return "poor";
  if (fraction >= BALL_EDGE_FIT_GOOD) return "good";
  if (fraction >= BALL_EDGE_FIT_FAIR) return "fair";
  return "poor";
}

/** Share of the editor's shorter side a snapped ball is zoomed to fill. */
export const BALL_FILL_VIEWPORT_FRACTION = 0.5;

/**
 * Whole-step editor zoom at which a ball of this radius fills about
 * BALL_FILL_VIEWPORT_FRACTION of the viewport, so a far ball is large enough
 * on screen to check its outline against.
 */
export function ballFillZoom(
  radius: number,
  imageWidth: number,
  imageHeight: number,
  viewportWidth: number,
  viewportHeight: number
): number {
  if (!(radius > 0)) return MIN_BALL_CIRCLE_ZOOM;
  const fittedScale = Math.min(
    Math.max(1, viewportWidth) / Math.max(1, imageWidth),
    Math.max(1, viewportHeight) / Math.max(1, imageHeight)
  );
  const target =
    (BALL_FILL_VIEWPORT_FRACTION *
      Math.min(Math.max(1, viewportWidth), Math.max(1, viewportHeight))) /
    (2 * radius * fittedScale);
  return clampBallCircleZoom(
    Math.max(MIN_BALL_CIRCLE_ZOOM, Math.floor(target / BALL_CIRCLE_ZOOM_STEP) * BALL_CIRCLE_ZOOM_STEP)
  );
}
