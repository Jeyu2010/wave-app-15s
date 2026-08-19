import { dropRapidOutliers } from "../sampleOutliers";
import { fitSineAtFrequency, type Sample } from "../signalAnalysis";

const FPS = 20;

function wave(
  periodSec: number,
  amplitude: number,
  extra: (index: number, timeSec: number) => number = () => 0
): Sample[] {
  return Array.from({ length: 25 * FPS }, (_unused, index) => {
    const timeSec = index / FPS;
    return {
      frameIndex: index,
      timeSec,
      y:
        amplitude * Math.sin((2 * Math.PI * timeSec) / periodSec) +
        extra(index, timeSec),
    };
  });
}

describe("dropping rapid outliers", () => {
  test("removes spikes and leaves everything else", () => {
    const spikes = new Set([30, 120, 210, 300, 390, 480]);
    const samples = wave(5, 60, (index) => (spikes.has(index) ? 400 : 0));
    const { samples: kept, rejected } = dropRapidOutliers(samples, FPS);

    expect(rejected).toBe(spikes.size);
    expect(kept).toHaveLength(samples.length - spikes.size);
    for (const sample of kept) expect(spikes.has(sample.frameIndex)).toBe(false);
  });

  test("a clean wave loses nothing", () => {
    const { samples: kept, rejected } = dropRapidOutliers(wave(5, 60), FPS);
    expect(rejected).toBe(0);
    expect(kept).toHaveLength(25 * FPS);
  });

  test("does not mistake steep but real wave motion for a spike", () => {
    // A short-period wave moves fast between samples; that is signal.
    const { rejected } = dropRapidOutliers(wave(2, 80), FPS);
    expect(rejected).toBe(0);
  });

  test("keeps large drift untouched — the fit removes it", () => {
    const drifting = wave(5, 60, (_index, timeSec) => 40 * timeSec);
    const { rejected } = dropRapidOutliers(drifting, FPS);
    expect(rejected).toBe(0);
  });

  test("a track that is all noise is left intact rather than gutted", () => {
    let seed = 3;
    const noise = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5);
    const samples: Sample[] = Array.from({ length: 200 }, (_u, index) => ({
      frameIndex: index,
      timeSec: index / FPS,
      y: noise() * 500,
    }));
    const { samples: kept } = dropRapidOutliers(samples, FPS);
    expect(kept.length).toBeGreaterThanOrEqual(samples.length * 0.5);
  });

  test("too few samples to judge are returned unchanged", () => {
    const few: Sample[] = [
      { frameIndex: 0, timeSec: 0, y: 1 },
      { frameIndex: 1, timeSec: 0.05, y: 900 },
    ];
    expect(dropRapidOutliers(few, FPS).samples).toHaveLength(2);
  });

  test("removing the spikes restores the true amplitude", () => {
    const spikes = new Set([30, 120, 210, 300, 390, 480]);
    const samples = wave(5, 60, (index) => (spikes.has(index) ? 400 : 0));
    const dirty = fitSineAtFrequency(samples, FPS, 1 / 5).amplitude;
    const clean = fitSineAtFrequency(
      dropRapidOutliers(samples, FPS).samples,
      FPS,
      1 / 5
    ).amplitude;

    expect(Math.abs(clean - 60) / 60).toBeLessThan(0.01);
    expect(Math.abs(clean - 60)).toBeLessThan(Math.abs(dirty - 60));
  });
});
