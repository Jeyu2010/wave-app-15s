import type { ColorProfile } from "./ballDetector";
import {
  completeSegmentCount,
  sectionAnchorTimesSec,
} from "../constants/measurement";

/** One anchor frame the user has to circle, in chronological order. */
export type Circling2Anchor = {
  sectionIndex: number;
  anchorTimeSec: number;
};

/**
 * The anchor frames to show after recording: one per complete analysis
 * section. A section whose 55-second window was cut short is never offered,
 * so the user is never asked to circle a frame that cannot be measured.
 */
export function circling2AnchorPlan(
  videoDurationMs: number
): Circling2Anchor[] {
  return sectionAnchorTimesSec(completeSegmentCount(videoDurationMs)).map(
    (anchorTimeSec, sectionIndex) => ({ sectionIndex, anchorTimeSec })
  );
}

/** A circle drawn on an anchor frame, still in that frame's own pixels. */
export type Circling2CircleInFrame = {
  x: number;
  y: number;
  radius: number;
};

/**
 * One finished Circling2 selection.
 *
 * P2/PXD2 are stored in the anchor frame's own pixel grid, which is the full
 * recorded-video frame. Display zoom is removed before this is built, so the
 * stored numbers never depend on how far the user zoomed in.
 */
export type Circling2Selection = {
  sectionIndex: number;
  anchorTimeSec: number;
  /** P2 — ball centre, original recorded-video pixels. */
  centerX: number;
  centerY: number;
  /** PXD2 — ball diameter, original recorded-video pixels. */
  pixelDiameter: number;
  /** The frame P2/PXD2 were measured on. */
  frameWidth: number;
  frameHeight: number;
  /**
   * Same selection as a fraction of the frame. Analysis frames are decoded
   * separately from these anchor thumbnails and can come back at a different
   * resolution, so this is what makes the conversion exact either way.
   */
  normalizedCenterX: number;
  normalizedCenterY: number;
  normalizedDiameter: number;
  /** C2, B2, H2, the saturation/value ranges and the normalized RGB stats. */
  profile: ColorProfile;
};

function positiveOrOne(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 1;
}

/**
 * Converts a circle drawn on an anchor frame into a stored selection.
 * `circle` must already be in frame pixels — every editor gesture divides by
 * the viewport scale, so the pinch/display zoom is gone by this point.
 */
export function buildCircling2Selection(
  anchor: Circling2Anchor,
  circle: Circling2CircleInFrame,
  frameWidth: number,
  frameHeight: number,
  profile: ColorProfile
): Circling2Selection {
  const safeWidth = positiveOrOne(frameWidth);
  const safeHeight = positiveOrOne(frameHeight);
  const pixelDiameter = Math.max(0, circle.radius * 2);
  return {
    sectionIndex: anchor.sectionIndex,
    anchorTimeSec: anchor.anchorTimeSec,
    centerX: circle.x,
    centerY: circle.y,
    pixelDiameter,
    frameWidth: safeWidth,
    frameHeight: safeHeight,
    normalizedCenterX: circle.x / safeWidth,
    normalizedCenterY: circle.y / safeHeight,
    normalizedDiameter: pixelDiameter / safeWidth,
    profile,
  };
}

export type Circling2FramePlacement = {
  x: number;
  y: number;
  pixelDiameter: number;
};

/**
 * Re-expresses a stored selection in the pixel grid of an analysis frame.
 * When the analysis frames match the anchor frame this is the identity.
 * The diameter uses the geometric mean of both axis scales so a frame that
 * somehow arrives with a different aspect ratio degrades smoothly instead of
 * silently trusting the width alone.
 */
export function scaleSelectionToFrame(
  selection: Circling2Selection,
  imageWidth: number,
  imageHeight: number
): Circling2FramePlacement {
  const safeWidth = positiveOrOne(imageWidth);
  const safeHeight = positiveOrOne(imageHeight);
  const scaleX = safeWidth / positiveOrOne(selection.frameWidth);
  const scaleY = safeHeight / positiveOrOne(selection.frameHeight);
  return {
    x: selection.normalizedCenterX * safeWidth,
    y: selection.normalizedCenterY * safeHeight,
    pixelDiameter: selection.pixelDiameter * Math.sqrt(scaleX * scaleY),
  };
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Defensive parse of the selections handed between screens as route params. */
export function parseCircling2Selections(value: unknown): Circling2Selection[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is Circling2Selection => {
      if (!entry || typeof entry !== "object") return false;
      const selection = entry as Partial<Circling2Selection>;
      return (
        finiteNumber(selection.sectionIndex) &&
        finiteNumber(selection.anchorTimeSec) &&
        finiteNumber(selection.centerX) &&
        finiteNumber(selection.centerY) &&
        finiteNumber(selection.pixelDiameter) &&
        selection.pixelDiameter > 0 &&
        finiteNumber(selection.frameWidth) &&
        finiteNumber(selection.frameHeight) &&
        finiteNumber(selection.normalizedCenterX) &&
        finiteNumber(selection.normalizedCenterY) &&
        finiteNumber(selection.normalizedDiameter) &&
        selection.profile !== null &&
        typeof selection.profile === "object"
      );
    })
    .sort((a, b) => a.sectionIndex - b.sectionIndex);
}

/** The selection that governs one analysis section. */
export function selectionForSection(
  selections: readonly Circling2Selection[],
  sectionIndex: number
): Circling2Selection | undefined {
  return selections.find(
    (selection) => selection.sectionIndex === sectionIndex
  );
}
