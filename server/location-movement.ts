import { distanceMeters, LOCATION_FRESH_MS, type LocationFix } from '../src/location-fix.ts';

// Shared with retained location History. A cluster identifies observed bounds only.
export const STAY_RADIUS_M = 35;
export const STAY_DURATION_MS = 180_000;
export function withinStayRadius(anchor: LocationFix, fix: LocationFix, radius: number) {
  return fix.accuracy <= radius && distanceMeters(anchor, fix) <= radius;
}

const WINDOW_MS = 300_000;
const MAX_FIXES = 32;
type ModeEvidence = 'walking_pace' | 'vehicle_pace' | 'undetermined';
type State = 'moving' | 'candidate_stay' | 'possible_pause' | 'undetermined';
export interface MovementEvidence {
  observations: {
    measurements: number; span_s: number; clustered_s: number; worst_accuracy_m: number; recent_movement_s_ago?: number;
    displacement_m?: number; heading_pattern?: 'consistent' | 'varied';
  };
  inference: {state: State; pace: ModeEvidence};
}

const measured = (fix: LocationFix) => Date.parse(fix.measured_at);
const mayBeStill = (fix: LocationFix) => fix.accuracy <= STAY_RADIUS_M && (fix.speed === undefined || fix.speed < 0.7);

// Require two resolved intervals in succession. One displaced fix or a speed
// reading at an otherwise stationary position is insufficient.
function travelPace(points: LocationFix[]): ModeEvidence | undefined {
  const [a, b, c] = points.slice(-3);
  if (!c || measured(c) - measured(a) < 15_000 || [a, b, c].some(p => p.accuracy > STAY_RADIUS_M)) return;
  const paces: number[] = [];
  for (const [from, to] of [[a, b], [b, c]]) {
    const seconds = (measured(to) - measured(from)) / 1000;
    const distance = distanceMeters(from, to);
    const pace = distance / seconds;
    if (distance <= from.accuracy + to.accuracy || pace < 0.4 || pace > 110 || (to.speed !== undefined && to.speed < 0.4)) return;
    paces.push(pace);
    if (to.speed !== undefined) paces.push(to.speed);
  }
  // A jump out and straight back can be a GPS artifact.
  if (distanceMeters(a, c) <= a.accuracy + c.accuracy) return;
  if (paces.every(pace => pace >= 0.5 && pace <= 2.4)) return 'walking_pace';
  if (paces.every(pace => pace >= 6)) return 'vehicle_pace';
  return 'undetermined';
}

/** Live, bounded workspace for the current grant; only the summary leaves it. */
export class LocationMovement {
  private points: LocationFix[] = [];
  private lastMoving?: number;

  clear() { this.points = []; this.lastMoving = undefined; }

  observe(fix: LocationFix): MovementEvidence {
    const time = measured(fix);
    const previous = this.points.at(-1);
    if (previous && time - measured(previous) > LOCATION_FRESH_MS) this.clear();
    if (previous && time === measured(previous)) {
      if (previous.latitude !== fix.latitude || previous.longitude !== fix.longitude ||
          previous.accuracy !== fix.accuracy || previous.speed !== fix.speed) this.clear();
      else this.points.pop();
    }
    this.points = this.points.filter(point => time - measured(point) <= WINDOW_MS);
    this.points.push(fix);
    if (this.points.length > MAX_FIXES) this.points.shift();
    if (this.lastMoving !== undefined && time - this.lastMoving > WINDOW_MS) this.lastMoving = undefined;

    const pace = travelPace(this.points);
    if (pace) this.lastMoving = time;
    let anchor: LocationFix | undefined;
    for (const point of this.points) {
      if (this.lastMoving !== undefined && measured(point) < this.lastMoving) continue;
      if (!mayBeStill(point)) anchor = undefined;
      else if (!anchor || !withinStayRadius(anchor, point, STAY_RADIUS_M)) anchor = point;
    }
    const clustered = anchor ? time - measured(anchor) : 0;
    const first = this.points[0];
    const state: State = pace ? 'moving' : clustered >= STAY_DURATION_MS ? 'candidate_stay' :
      clustered > 0 && this.lastMoving !== undefined ? 'possible_pause' : 'undetermined';
    const headings = this.points.slice(-3).map(point => point.heading);
    const headingsKnown = headings.every((value): value is number => value !== undefined);
    const consistent = headingsKnown && headings.every(value => Math.abs((value - headings[0] + 540) % 360 - 180) <= 30);
    return {
      observations: {measurements: this.points.length, span_s: (time - measured(first)) / 1000,
        clustered_s: clustered / 1000, worst_accuracy_m: Math.max(...this.points.map(point => point.accuracy)),
        ...(this.points.length > 1 ? {displacement_m: Math.round(distanceMeters(first, fix))} : {}),
        ...(this.lastMoving !== undefined ? {recent_movement_s_ago: (time - this.lastMoving) / 1000} : {}),
        ...(pace && headingsKnown ? {heading_pattern: consistent ? 'consistent' as const : 'varied' as const} : {})},
      inference: {state, pace: pace ?? 'undetermined'},
    };
  }
}
