import { writeFile } from 'node:fs/promises';
import { g2Path } from '../apps/web/src/lib/g2-corners.ts';

const width = 180, height = 72;
function roundPath(r) {
  return `M${r} 0 H${width-r} A${r} ${r} 0 0 1 ${width} ${r} V${height-r} A${r} ${r} 0 0 1 ${width-r} ${height} H${r} A${r} ${r} 0 0 1 0 ${height-r} V${r} A${r} ${r} 0 0 1 ${r} 0 Z`;
}
function squircle(r) {
  const points = [];
  for (const map of [
    (u,v) => [width-r+r*u,r*v], (u,v) => [width-r*v,height-r+r*u],
    (u,v) => [r-r*u,height-r*v], (u,v) => [r*v,r-r*u],
  ]) {
    for (let i=0; i<=128; i++) {
      const u=i/128, v=1-Math.pow(1-Math.pow(u,4),0.25);
      points.push(map(u,v).map(n=>n.toFixed(4)).join(' '));
    }
  }
  return `M${points.join(' L')} Z`;
}
const rows = [24,36].map((r, row) => {
  const paths = [roundPath(r), squircle(r), g2Path(width,height,Array(4).fill([r,r]))];
  return paths.map((d,col)=>`<g transform="translate(${30+col*220} ${65+row*135})"><path d="${d}" fill="#e1e4e8" stroke="#434a54" stroke-width="2"/><text x="90" y="42" text-anchor="middle" fill="#252a30" font-size="14">${row ? 'Capsule' : 'Panel'}</text></g>`).join('');
}).join('');
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="680" height="335" viewBox="0 0 680 335"><rect width="680" height="335" fill="#fff"/><g font-family="system-ui,sans-serif" fill="#252a30" font-size="15"><text x="30" y="35">Before: circular arc</text><text x="250" y="35">After: n = 4</text><text x="470" y="35">Fallback: cubic G2</text></g>${rows}</svg>`;
await writeFile(new URL('../docs/architecture/g2-corner-comparison.svg', import.meta.url), svg);

