/**
 * The capture frame: one centred square (side = the shorter stream dimension),
 * identical on every device. Framing measured against frame WIDTH meant two
 * framings (width is a laptop's long side but a portrait phone's short side),
 * so the visible feed, the guide and every framing metric all use the square —
 * display and metrics together, so on-screen framing never disagrees with the
 * gate. Detection still runs on the full frame, so a second face just outside
 * the square still aborts the capture.
 */

/**
 * The guide art canvas, authored 200x150 for 4:3; the square view crops the
 * viewBox to 150x150 about the face axis (x=100), so the art is unchanged.
 */
export const GUIDE_ART_W = 200;
export const GUIDE_ART_H = 150;

/**
 * The constant `viewBox` (stream-independent, so nothing to refit on rotate).
 * Extremes fit: oval x 56-144, turn chevrons x=28/172 against bounds 25/175.
 */
export const GUIDE_VIEWBOX = '25 0 150 150';

/** Side of the centred square crop: the shorter stream dimension. */
export function squareSide(videoW: number, videoH: number): number {
  if (!videoW || !videoH) return 480;      // sane default before metadata lands
  return Math.min(videoW, videoH);
}

/** Left edge of the centred square crop, in full-frame pixels. */
export function squareOriginX(videoW: number, videoH: number): number {
  if (!videoW || !videoH) return 0;
  return (videoW - squareSide(videoW, videoH)) / 2;
}

/** Top edge of the centred square crop, in full-frame pixels. */
export function squareOriginY(videoW: number, videoH: number): number {
  if (!videoW || !videoH) return 0;
  return (videoH - squareSide(videoW, videoH)) / 2;
}
