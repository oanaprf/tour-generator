export const LOCALES = ["en", "ro"] as const;
export type Locale = (typeof LOCALES)[number];

/** Author-facing copy; `en` is required and used as the fallback. */
export type LocalizedText = { en: string } & Partial<Record<Locale, string>>;

export type Point = [x: number, y: number];

/**
 * How pixels map to view directions: `flat`, `equirectangular` and `box` render, `depth` is
 * reserved. `box` is a square room seen from its centre, one flat image per wall, each loaded
 * at its own resolution; the photo's `image` is then only the fallback and thumbnail source.
 */
export type Projection =
  | { kind: "flat" }
  | ({ kind: "equirectangular" } & LatitudeMapping)
  | ({
      kind: "box";
      /** The four walls, in the order met turning right; the first is straight ahead at yaw 0. */
      walls: BoxWall[];
      /** Plain colours for the areas the wall images do not cover, each channel 0 to 1. */
      ceiling: [number, number, number];
      floor: [number, number, number];
    } & LatitudeMapping)
  | { kind: "depth"; depthMap: string };

/**
 * One wall of a `box` room: a straight-on camera view of it from the centre of the room. The
 * view may be wider than the wall, showing some of the side walls, ceiling and floor.
 */
export interface BoxWall extends PhotoImage {
  /** Where the wall's left and right corners sit across the image, 0 to 1. Default [0, 1]. */
  span?: [number, number];
  /** Image row at eye level, 0 (top) to 1 (bottom). Default 0.5. */
  horizon?: number;
  /** Horizontal field of view in degrees; with `yaw`, places the photo for stitching instead of `span`. */
  fov?: number;
  /** Degrees the photo points right (+) or left (−) of its wall's centre. */
  yaw?: number;
}

/**
 * Correction for a panorama that is not a true equirectangular image, so straight lines in
 * the room stay straight on screen. A true one needs neither value.
 */
export interface LatitudeMapping {
  /** Image row of the horizon, 0 (top) to 1 (bottom). Default 0.5. */
  horizon?: number;
  /** Vertical angle the image height stands for, as a multiple of 180°. Default 1. */
  latScale?: number;
  /** Widest field of view, in degrees. Default 90; a corrected panorama may need more. */
  maxFov?: number;
  /** How far the view may look up or down, in degrees. Default 20. */
  maxPitch?: number;
}

export type ProjectionKind = Projection["kind"];

export interface PhotoImage {
  /** Path prefix; variants are served as `${base}-${width}.webp`. */
  base: string;
  widths: number[];
  width: number;
  height: number;
}

/** Floor-plan pose: `yaw` is degrees clockwise from plan-up at image centre, `hfov` is 360 for panoramas. */
export interface CameraPose {
  x: number;
  y: number;
  yaw: number;
  hfov: number;
}

/** Hotspot position: normalised x/y on flat photos, degrees from image centre on panoramas. */
export type HotspotPosition =
  | { type: "image"; x: number; y: number }
  | { type: "spherical"; yaw: number; pitch: number };

/** walk/door: in-scene marker that moves you. turn-left/right: same spot, shown at the screen edges. */
export type HotspotKind = "walk" | "door" | "turn-left" | "turn-right";

export interface Hotspot {
  id: string;
  kind: HotspotKind;
  targetId: string;
  position?: HotspotPosition;
  label?: LocalizedText;
}

export interface ViewFocus {
  cx: number;
  cy: number;
  zoom: number;
}

export interface TourPhoto {
  id: string;
  roomId: string;
  title?: LocalizedText;
  image: PhotoImage;
  projection: Projection;
  camera: CameraPose;
  initialView?: ViewFocus;
  hotspots: Hotspot[];
}

export interface Room {
  id: string;
  name: LocalizedText;
  outline: Point[];
  defaultPhotoId?: string;
}

export interface FloorPlan {
  width: number;
  height: number;
  /** Gaps drawn into walls (doorways). */
  openings: [Point, Point][];
  /** Glazed wall segments. */
  windows: [Point, Point][];
  entrance?: [Point, Point];
}

export interface TourConfig {
  version: 1;
  title: LocalizedText;
  startPhotoId: string;
  floorPlan: FloorPlan;
  rooms: Room[];
  photos: TourPhoto[];
}

export interface PhotoAsset {
  room: string;
  source: string;
  projection?: "flat" | "equirectangular";
  widths?: number[];
  width: number;
  height: number;
  blurDataURL: string;
}

export type PhotoManifest = Record<string, PhotoAsset>;
