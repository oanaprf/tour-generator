import type { CameraPose } from "./types";

/** Wraps an angle to (-180, 180]. */
export function normalizeAngle(deg: number): number {
  const a = ((deg % 360) + 360) % 360;
  return a > 180 ? a - 360 : a;
}

/** Plan bearing from a to b; 0 = plan-up, clockwise. */
export function bearing(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return (Math.atan2(b.x - a.x, -(b.y - a.y)) * 180) / Math.PI;
}

export function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/** Approximate horizontal look direction for a flat photo panned to `focusX`. */
export function yawForImageX(camera: CameraPose, cx: number): number {
  const half = (camera.hfov * Math.PI) / 360;
  const offset = Math.atan((cx - 0.5) * 2 * Math.tan(half));
  return camera.yaw + (offset * 180) / Math.PI;
}
