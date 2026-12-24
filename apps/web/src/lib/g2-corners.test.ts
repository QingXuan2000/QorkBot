import { describe, expect, it } from 'vitest';
import { g2Path, type CornerRadii } from './g2-corners';

type Point = [number, number];
type Cubic = [Point, Point, Point, Point];
const subtract = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1]];
const cross = (a: Point, b: Point) => a[0] * b[1] - a[1] * b[0];
function endpoint(c: Cubic, end: boolean) {
  const [a, b, d] = end ? [c[3], c[2], c[1]] : [c[0], c[1], c[2]];
  const v = end ? subtract(a, b) : subtract(b, a);
  const acceleration: Point = [a[0] - 2 * b[0] + d[0], a[1] - 2 * b[1] + d[1]];
  // Cubic derivatives: 3v and 6a.
  return { tangent: v, curvature: 18 * cross(v, acceleration) / Math.pow(3 * Math.hypot(...v), 3) };
}

function cubics(path: string): Cubic[] {
  let at: Point = [0, 0];
  const result: Cubic[] = [];
  for (const [, command, args] of path.matchAll(/([MCHVZ])([^MCHVZ]*)/g)) {
    const n = args!.trim().split(/\s+/).map(Number);
    if (command === 'M') at = [n[0]!, n[1]!];
    if (command === 'H') at = [n[0]!, at[1]];
    if (command === 'V') at = [at[0], n[0]!];
    if (command === 'C') {
      const c: Cubic = [at, [n[0]!, n[1]!], [n[2]!, n[3]!], [n[4]!, n[5]!]];
      result.push(c);
      at = c[3];
    }
  }
  return result;
}

describe('G2 corner paths', () => {
  const cases: [number, number, CornerRadii][] = [
    [120, 48, [[12, 12], [12, 12], [12, 12], [12, 12]]],
    [120, 32, [[16, 16], [16, 16], [16, 16], [16, 16]]],
    [100, 60, [[18, 12], [9, 15], [22, 10], [8, 20]]],
  ];
  it.each(cases)('matches tangent and curvature for %i × %i', (w, h, radii) => {
    const curves = cubics(g2Path(w, h, radii));
    expect(curves).toHaveLength(8);
    for (let i = 0; i < curves.length; i += 2) {
      const first = curves[i]!, second = curves[i + 1]!;
      expect(endpoint(first, false).curvature).toBeCloseTo(0, 6);
      expect(endpoint(second, true).curvature).toBeCloseTo(0, 6);
      const a = endpoint(first, true), b = endpoint(second, false);
      expect(cross(a.tangent, b.tangent)).toBeCloseTo(0, 5);
      expect(a.curvature).toBeCloseTo(b.curvature, 5);
    }
  });
});
