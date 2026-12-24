# WebUI corner geometry

Corner extents are defined by `--radius-xs` through `--radius-2xl` and
`--radius-full` in `tokens.css`. `g2-corners.css` selects the native CSS
`squircle` shape where available. Logo artwork, `bot-avatars`, and true circles
are intentionally preserved.

The corner scale is 9, 16, 22, 28, 35 and 44 pixels for xs through
2xl. CSS normalizes extents to fit smaller controls; full and circle tokens
retain their existing semantics.

The native squircle is the superellipse x^4 + y^4 = 1. Near its horizontal
endpoint, y = 1 - (1 - x^4)^(1/4) = x^4/4 + O(x^8). The first, second and
third derivatives vanish at the join. Thus curvature and its derivative with
respect to arc length tend to zero, as on the straight edge. The other endpoint
follows by symmetry. Scaling the axes preserves zero endpoint curvature.

The fallback uses two cubic Béziers per corner. In normalized coordinates their
control points are (0,0), (1/4,0), (1/2,0), (3/4,1/4), then
(3/4,1/4), (1,1/2), (1,3/4), (1,1). At the straight edges the first two
control segments are collinear, giving zero curvature. At the middle both
velocity vectors are 3(1/4,1/4); the accelerations differ only by a vector
parallel to the velocity, so their signed curvatures agree. The result is G2.

The DOM fallback clips and paints borders using that path. CSS clipping also
clips external shadows and focus rings. Dialogs, the composer and inspector use separate frames with
SVG shadows derived from the clipped surface. Eligible boxes with visible
overflow and unused pseudo-elements also paint their shadow and hit surface
separately using the same G2 path. Framed controls draw offset focus outlines
outside the surface using G2 paths. Other focused controls use a separate,
noninteractive overlay following the control, scroll containers and G2 ancestor
clip paths. The overlay composes 2D transforms, including rotation and skew.
Shadow spread is also constructed with G2 paths. Browser-owned popups and scrollbar pseudo-elements
remain platform rendered. Lucide icons use the library directly. Native support is preferred for full shadow and focus behavior.

## Remaining geometry and exceptions

| Source | Reason |
| --- | --- |
| `BrandMark.tsx`, `public/favicon.svg`, `logo.png`, `favicon.png` | Logo artwork is preserved by request. |
| `BotAvatar.tsx` / `bot-avatars` | Canvas artwork is preserved by request. |
| Circle token, status dots, switch thumbs and avatar choices | True circles are preserved. |
| Lucide SVG artwork | Uses lucide-react directly; icon geometry is outside the corner audit. |
| Select popups | Browsers supporting `base-select`, `::picker(select)` and `corner-shape` render the picker with the shared G2 token. Other browsers retain their platform picker and its shape is outside application control. |
| Scrollbar pseudo-elements | Platform controlled; scrollbar shaping depends on browser support. |
| Non-native DOM fallback | Nonfocused boxes that cannot use a frame may still clip external shadows. Focus overlays support 2D affine transforms; perspective, 3D transforms and non-G2 ancestor clipping are not exact. Pseudo-elements and browser-owned parts do not use the DOM adapter. These do not meet the full contour requirement. |

The native path covers CSS boxes, including their borders, backgrounds, clipping,
hit testing and focus outlines. The fallback is not equivalent for all effects.

The [comparison](g2-corner-comparison.svg) shows circular arcs, the native
superellipse, and the fallback curve at equal extents. Regenerate with
`node scripts/g2-corner-comparison.mjs`.

The same dialog at the same size and corner extent: [G1](g2-comparison/g1-dialog.png)
and [G2](g2-comparison/g2-dialog.png). These compare the old circular geometry
with the new native geometry, using the current token sizes. Regenerate with
`G2_CAPTURE_DIR=docs/architecture/g2-comparison node scripts/check-g2-fallback.mjs`
in a shell that supports that environment assignment (or set the variable in
PowerShell first). The capture requires a browser with native corner shaping.

After building the WebUI, run `node scripts/check-g2-fallback.mjs` to
exercise the fallback in an isolated Chromium instance. The check forces the
fallback, opens a dialog and checks the inspector frame and clipping. Set
`G2_BROWSER` if the browser executable is outside the standard paths.

The [source inventory](g2-source-inventory.json) lists CSS and inline corner
declarations with file and line numbers. Regenerate it with
`node scripts/inventory-web-corners.mjs`. It does not enumerate runtime
browser defaults or pixels inside artwork. For rendered settings and mobile
screens, run the Chromium check with `G2_AUDIT=1`. Its navigation covers
available screens in the local state; it cannot prove geometry for every
possible data state.

