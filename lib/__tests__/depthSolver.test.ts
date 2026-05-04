import { computeDepth } from "../depthSolver";

// Table 1 from your paper: T = 8s
// When At/As < 1, wave hasn't grown yet → deep branch
// When At/As > 1, wave is amplifying → shallow branch
const table1 = [
  { ratio: 0.96, expectedDepth: 30.7, branch: "deep" as const },
  { ratio: 0.931, expectedDepth: 21.6, branch: "deep" as const },
  { ratio: 0.929, expectedDepth: 12.1, branch: "shallow" as const },
  { ratio: 0.986, expectedDepth: 6.73, branch: "shallow" as const },
  { ratio: 1.092, expectedDepth: 3.67, branch: "shallow" as const },
  { ratio: 1.343, expectedDepth: 1.39, branch: "shallow" as const },
];

const T = 8;
const As = 1;

describe("Depth solver - Table 1 verification", () => {
  table1.forEach(({ ratio, expectedDepth, branch }) => {
    test(`At/As = ${ratio} → depth ≈ ${expectedDepth} m (${branch})`, () => {
      const At = ratio * As;
      const depth = computeDepth(T, As, At, branch);

      const error =
        Math.abs(depth - expectedDepth) / expectedDepth;
      expect(error).toBeLessThan(0.01);
    });
  });
});
