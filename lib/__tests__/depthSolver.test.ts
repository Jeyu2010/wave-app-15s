import { computeDepth } from "../depthSolver";
import { G, Z_S } from "../../constants/physics";

// With z_s on the shallow/increasing branch of G(z), the reference is the
// deepest realistic point in the shoaling zone. We assert physical
// monotonicity and boundary behavior instead of paper-Table-1 numbers
// (those were derived assuming z_s = π).

const T = 8;
const As = 1;
const omega = (2 * Math.PI) / T;
const refDepth = (Z_S * G * Math.tanh(Z_S)) / (omega * omega);

describe("depth solver (z_s = 0.63 shoaling reference)", () => {
  test("At = As → depth ≈ reference depth h_s = z_s · g · tanh(z_s) / ω²", () => {
    const depth = computeDepth(T, As, As);
    expect(Math.abs(depth - refDepth) / refDepth).toBeLessThan(0.005);
  });

  test("amplitude grows shoreward → depth decreases monotonically", () => {
    const ratios = [1.0, 1.1, 1.3, 1.6, 2.0];
    const depths = ratios.map((r) => computeDepth(T, As, r * As));
    for (let i = 1; i < depths.length; i++) {
      expect(depths[i]).toBeLessThan(depths[i - 1]);
    }
  });

  test("small amplitude drop below reference → slightly deeper than h_s", () => {
    const depth = computeDepth(T, As, 0.95 * As);
    expect(depth).toBeGreaterThan(refDepth);
  });

  test("large amplitude drop is outside the model → throws", () => {
    // (As/At)² · G_zs exceeds G_max (≈0.60) for At < ~0.91·As.
    expect(() => computeDepth(T, As, 0.5 * As)).toThrow();
  });
});
