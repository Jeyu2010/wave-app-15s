export type BallProjectionInput = {
  xPx: number;
  yPx: number;
  pixelDiameter: number;
  focalPx: number;
  focalYPx?: number;
  principalX: number;
  principalY: number;
  physicalDiameterM: number;
  rollRad?: number;
  pitchDownRad?: number;
  radiusUncertaintyPx?: number;
};

export type BallWorldPosition = {
  rangeM: number;
  horizontalDistanceM: number;
  verticalDownM: number;
  lateralM: number;
  forwardHorizontalM: number;
  angularRadiusRad: number;
  relativeRangeUncertainty: number;
};

/**
 * Reconstructs the centre of a spherical ball from its apparent circle.
 * Camera axes are x-right, y-down, z-forward. Roll and pitch rotate that ray
 * into gravity-aligned coordinates, so wave amplitude is measured in metres
 * directly instead of converting a 2-D pixel amplitude at one median scale.
 */
export function reconstructBallWorldPosition(
  input: BallProjectionInput
): BallWorldPosition {
  const {
    xPx,
    yPx,
    pixelDiameter,
    focalPx,
    focalYPx = focalPx,
    principalX,
    principalY,
    physicalDiameterM,
    rollRad = 0,
    pitchDownRad = 0,
    radiusUncertaintyPx = 0,
  } = input;
  if (
    !Number.isFinite(pixelDiameter) ||
    !Number.isFinite(focalPx) ||
    !Number.isFinite(focalYPx) ||
    !Number.isFinite(physicalDiameterM) ||
    pixelDiameter <= 0 ||
    focalPx <= 0 ||
    focalYPx <= 0 ||
    physicalDiameterM <= 0
  ) {
    throw new Error("Ball geometry requires positive diameter and focal length");
  }

  const pixelRadius = pixelDiameter / 2;
  const radiusFocalPx = Math.sqrt(focalPx * focalYPx);
  const angularRadiusRad = Math.atan(pixelRadius / radiusFocalPx);
  const physicalRadiusM = physicalDiameterM / 2;
  const rangeM = physicalRadiusM / Math.max(1e-9, Math.sin(angularRadiusRad));

  const rayX = (xPx - principalX) / focalPx;
  const rayY = (yPx - principalY) / focalYPx;
  const inverseNorm = 1 / Math.hypot(rayX, rayY, 1);
  const cameraX = rayX * inverseNorm * rangeM;
  const cameraY = rayY * inverseNorm * rangeM;
  const cameraZ = inverseNorm * rangeM;

  const cosRoll = Math.cos(rollRad);
  const sinRoll = Math.sin(rollRad);
  const lateralM = cameraX * cosRoll + cameraY * sinRoll;
  const rollCorrectedDownM = -cameraX * sinRoll + cameraY * cosRoll;

  const cosPitch = Math.cos(pitchDownRad);
  const sinPitch = Math.sin(pitchDownRad);
  const verticalDownM =
    rollCorrectedDownM * cosPitch + cameraZ * sinPitch;
  const forwardHorizontalM =
    cameraZ * cosPitch - rollCorrectedDownM * sinPitch;
  const horizontalDistanceM = Math.hypot(lateralM, forwardHorizontalM);

  return {
    rangeM,
    horizontalDistanceM,
    verticalDownM,
    lateralM,
    forwardHorizontalM,
    angularRadiusRad,
    relativeRangeUncertainty: Math.max(
      0,
      radiusUncertaintyPx / Math.max(0.5, pixelRadius)
    ),
  };
}
