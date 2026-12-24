import { describe, expect, it } from 'vitest';
import { outlineImage, outerShadows, shadowImage } from './g2-shadow-image';

describe('G2 shadow images', () => {
  it('parses independent computed shadow layers', () => {
    expect(outerShadows('rgb(0, 0, 0) 0px 2px 8px 0px, rgb(0 0 0 / 0.1) -1px 1px 2px 3px'))
      .toEqual([
        { color: 'rgb(0, 0, 0)', x: 0, y: 2, blur: 8, spread: 0 },
        { color: 'rgb(0 0 0 / 0.1)', x: -1, y: 1, blur: 2, spread: 3 },
      ]);
    expect(outerShadows('inset rgb(0, 0, 0) 0px 0px 2px 0px')).toBeNull();
    expect(outerShadows('none')).toBeNull();
  });

  it('allocates space outside the surface and knocks out its interior', () => {
    const radii = [[12, 12], [12, 12], [12, 12], [12, 12]] as const;
    const image = shadowImage(100, 40, radii, [{ x: 0, y: 4, blur: 8, spread: 0, color: 'rgb(0, 0, 0)' }]);
    expect(image.width).toBeGreaterThan(100);
    expect(image.height).toBeGreaterThan(40);
    const svg = decodeURIComponent(image.url);
    expect(svg).toContain('mask="url(#outside)"');
    expect(svg).toContain('stdDeviation="4"');
    expect(svg).not.toContain('${');
  });

  it('constructs spread and offset outlines as G2 paths', () => {
    const radii = [[12, 12], [12, 12], [12, 12], [12, 12]] as const;
    const spread = decodeURIComponent(shadowImage(100, 40, radii,
      [{ x: 0, y: 0, blur: 0, spread: 4, color: 'black' }]).url);
    expect(spread).toContain('translate(-4 -4)');
    expect(spread).not.toContain('feMorphology');
    const outline = outlineImage(100, 40, radii, 2, 3, 'red');
    const svg = decodeURIComponent(outline.url);
    expect(svg).toContain('translate(-5 -5)');
    expect(svg).toContain('translate(-3 -3)');
    expect(svg).toContain('mask="url(#ring)"');
    expect(outline.width).toBeGreaterThan(110);
  });
});
