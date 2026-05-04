// Acceleration due to gravity (m/s²)
export const G = 9.81;

// Dimensionless depth at the start of shoaling: z_s = kh = π
// This corresponds to h/λ = 1/2 (deep water boundary)
export const Z_S = Math.PI;

// Precomputed reference values at z_s = π
// n(z) = 0.5 * (1 + 2z / sinh(2z))
export const N_S =
  0.5 * (1 + (2 * Z_S) / Math.sinh(2 * Z_S));

// G(z_s) = n(z_s) * tanh(z_s)
export const G_ZS = N_S * Math.tanh(Z_S);