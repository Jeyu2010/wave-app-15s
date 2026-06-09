// Acceleration due to gravity (m/s²)
export const G = 9.81;

// Dimensionless depth (kh) at the reference point — where shoaling lifts the
// wave back above its deep-water height, i.e. where it visibly "starts to rise."
// This is the depth assumed at segment 1 (where the user throws the ball).
// kh ≈ 0.63 corresponds to h/λ ≈ 0.10 (e.g. ~5.6 m for a 6 s wave).
export const Z_S = 0.63;

// Precomputed reference values at z_s = 0.63
// n(z) = 0.5 * (1 + 2z / sinh(2z))
export const N_S =
  0.5 * (1 + (2 * Z_S) / Math.sinh(2 * Z_S));

// G(z_s) = n(z_s) * tanh(z_s)
export const G_ZS = N_S * Math.tanh(Z_S);
