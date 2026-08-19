export type TrackPoint = { x: number; y: number };

export type TrackPlotFit = {
  /** Same scale on both axes, so the drawn shape is the real shape. */
  scale: number;
  offsetX: number;
  offsetY: number;
  /** Extent of the motion in image pixels, for the caption. */
  spanX: number;
  spanY: number;
  project: (point: TrackPoint) => { x: number; y: number };
};

/** Never divide by an extent smaller than this. */
const MIN_EXTENT_PX = 1;
const PADDING_FRACTION = 0.08;

/**
 * Fits a tracked path into a plot box using one scale for both axes.
 *
 * The previous mapping scaled x by plotWidth/imageWidth and y by
 * plotHeight/imageHeight independently. For a portrait 1080x1920 frame in a
 * 320x112 box that exaggerated x by 5x, so a ball bobbing straight up and down
 * was drawn as a wide horizontal smear. Zooming to the track's own bounding
 * box with a single scale keeps the motion's true proportions and makes small
 * movements visible.
 */
export function fitTrackToPlot(
  points: readonly TrackPoint[],
  plotWidth: number,
  plotHeight: number
): TrackPlotFit {
  const usable = points.filter(
    (point) => Number.isFinite(point.x) && Number.isFinite(point.y)
  );
  const identity: TrackPlotFit = {
    scale: 1,
    offsetX: plotWidth / 2,
    offsetY: plotHeight / 2,
    spanX: 0,
    spanY: 0,
    project: () => ({ x: plotWidth / 2, y: plotHeight / 2 }),
  };
  if (usable.length === 0) return identity;

  const xs = usable.map((point) => point.x);
  const ys = usable.map((point) => point.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = maxX - minX;
  const spanY = maxY - minY;

  // Pad relative to the longer side so a thin track keeps its thinness
  // instead of being inflated into a blob by axis-relative padding.
  const padding = Math.max(
    MIN_EXTENT_PX,
    Math.max(spanX, spanY) * PADDING_FRACTION
  );
  const boxWidth = Math.max(MIN_EXTENT_PX, spanX + padding * 2);
  const boxHeight = Math.max(MIN_EXTENT_PX, spanY + padding * 2);
  const scale = Math.min(plotWidth / boxWidth, plotHeight / boxHeight);

  const boxMinX = minX - padding;
  const boxMinY = minY - padding;
  const offsetX = (plotWidth - boxWidth * scale) / 2;
  const offsetY = (plotHeight - boxHeight * scale) / 2;

  return {
    scale,
    offsetX,
    offsetY,
    spanX,
    spanY,
    project: (point) => ({
      x: offsetX + (point.x - boxMinX) * scale,
      y: offsetY + (point.y - boxMinY) * scale,
    }),
  };
}
