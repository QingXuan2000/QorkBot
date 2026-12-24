import { describe, expect, it } from 'vitest';
import { outerShadowRing } from './g2-shadow-ring';

describe('outerShadowRing', () => {
  it('keeps spread only rings, including comma separated colors', () => {
    expect(outerShadowRing('rgb(0, 0, 0) 0px 0px 0px 2px, rgb(255, 255, 255) 0px 0px 0px 4px'))
      .toEqual({ width: 4, color: 'rgb(255, 255, 255)' });
  });
  it('does not treat blur, offsets or inset shadows as rings', () => {
    expect(outerShadowRing('rgb(0 0 0 / 0.2) 0px 2px 8px 0px')).toBeNull();
    expect(outerShadowRing('inset rgb(0, 0, 0) 0px 0px 0px 2px')).toBeNull();
    expect(outerShadowRing('none')).toBeNull();
  });
});
