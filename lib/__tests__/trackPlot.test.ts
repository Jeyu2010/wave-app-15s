import { fitTrackToPlot, type TrackPoint } from "../trackPlot";

const W = 320;
const H = 200;

/** A ball bobbing straight up and down with a little sideways wobble. */
function verticalBob(): TrackPoint[] {
  return Array.from({ length: 40 }, (_unused, index) => ({
    x: 540 + Math.sin(index * 0.7) * 20,
    y: 900 + Math.sin(index * 0.4) * 300,
  }));
}

describe("track plot fitting", () => {
  test("uses one scale for both axes", () => {
    const fit = fitTrackToPlot(verticalBob(), W, H);
    const a = fit.project({ x: 0, y: 0 });
    const b = fit.project({ x: 100, y: 100 });
    // Equal movement in image space must draw equal movement on screen.
    expect(b.x - a.x).toBeCloseTo(b.y - a.y, 10);
    expect(b.x - a.x).toBeCloseTo(100 * fit.scale, 10);
  });

  test("a vertical bob draws taller than it is wide", () => {
    const fit = fitTrackToPlot(verticalBob(), W, H);
    const projected = verticalBob().map(fit.project);
    const width =
      Math.max(...projected.map((p) => p.x)) -
      Math.min(...projected.map((p) => p.x));
    const height =
      Math.max(...projected.map((p) => p.y)) -
      Math.min(...projected.map((p) => p.y));
    expect(height).toBeGreaterThan(width * 3);
  });

  test("the old independent scaling inverted a real recorded track", () => {
    // Proportions measured off the reported screenshot: about 507 px of
    // horizontal range against 686 px of vertical. Genuinely more vertical
    // than horizontal, but x was scaled 5.08x harder, so it drew as a wide
    // smear. The old mapping is reproduced here as the regression guard.
    const recorded: TrackPoint[] = Array.from({ length: 60 }, (_u, i) => ({
      x: 540 + Math.sin(i * 0.9) * 253,
      y: 900 + Math.sin(i * 0.4) * 343,
    }));

    const oldX = recorded.map((p) => (p.x / 1080) * 320);
    const oldY = recorded.map((p) => (p.y / 1920) * 112);
    const oldWidth = Math.max(...oldX) - Math.min(...oldX);
    const oldHeight = Math.max(...oldY) - Math.min(...oldY);
    expect(oldWidth).toBeGreaterThan(oldHeight);

    // The fixed mapping reports it the right way round.
    const fit = fitTrackToPlot(recorded, W, H);
    const projected = recorded.map(fit.project);
    const width =
      Math.max(...projected.map((p) => p.x)) -
      Math.min(...projected.map((p) => p.x));
    const height =
      Math.max(...projected.map((p) => p.y)) -
      Math.min(...projected.map((p) => p.y));
    expect(height).toBeGreaterThan(width);
    expect(fit.spanY).toBeGreaterThan(fit.spanX);
  });

  test("a sideways swing draws wider than it is tall", () => {
    const sideways: TrackPoint[] = Array.from({ length: 40 }, (_u, i) => ({
      x: 540 + Math.sin(i * 0.4) * 300,
      y: 900 + Math.sin(i * 0.7) * 20,
    }));
    const fit = fitTrackToPlot(sideways, W, H);
    const projected = sideways.map(fit.project);
    const width =
      Math.max(...projected.map((p) => p.x)) -
      Math.min(...projected.map((p) => p.x));
    const height =
      Math.max(...projected.map((p) => p.y)) -
      Math.min(...projected.map((p) => p.y));
    expect(width).toBeGreaterThan(height * 3);
  });

  test("fills the box without overflowing it", () => {
    const fit = fitTrackToPlot(verticalBob(), W, H);
    for (const projected of verticalBob().map(fit.project)) {
      expect(projected.x).toBeGreaterThanOrEqual(0);
      expect(projected.x).toBeLessThanOrEqual(W);
      expect(projected.y).toBeGreaterThanOrEqual(0);
      expect(projected.y).toBeLessThanOrEqual(H);
    }
    const heights = verticalBob().map(fit.project).map((p) => p.y);
    // The dominant axis should actually use the box, not sit in a corner.
    expect(Math.max(...heights) - Math.min(...heights)).toBeGreaterThan(H * 0.7);
  });

  test("reports the real extent of the motion", () => {
    const fit = fitTrackToPlot(
      [
        { x: 100, y: 200 },
        { x: 240, y: 880 },
      ],
      W,
      H
    );
    expect(fit.spanX).toBe(140);
    expect(fit.spanY).toBe(680);
  });

  test("survives degenerate tracks without producing NaN", () => {
    for (const points of [
      [] as TrackPoint[],
      [{ x: 10, y: 10 }],
      [
        { x: 10, y: 10 },
        { x: 10, y: 10 },
      ],
      [
        { x: NaN, y: 3 },
        { x: 5, y: 5 },
      ],
    ]) {
      const fit = fitTrackToPlot(points, W, H);
      const projected = fit.project({ x: 10, y: 10 });
      expect(Number.isFinite(projected.x)).toBe(true);
      expect(Number.isFinite(projected.y)).toBe(true);
      expect(Number.isFinite(fit.scale)).toBe(true);
    }
  });
});
