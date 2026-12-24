import { useEffect, useRef, useState } from 'react';

type Point = { x: number; y: number };
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function ZoomPanStage({ src, alt, zoom, onZoom, width, minZoom = 1, maxZoom = 4 }: {
  src: string; alt: string; zoom: number; onZoom: (zoom: number) => void;
  width?: number; minZoom?: number; maxZoom?: number;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const position = useRef<Point>({ x: 0, y: 0 });
  const scale = useRef(zoom);
  const [pan, setPan] = useState<Point>(position.current);
  const [dragging, setDragging] = useState(false);
  scale.current = zoom;

  const place = (point: Point, atZoom: number) => {
    const box = stage.current;
    const img = image.current;
    if (!box || !img) return;
    const maxX = Math.max(0, (img.offsetWidth * atZoom - box.clientWidth) / 2, img.offsetWidth * (atZoom - 1) / 2);
    const maxY = Math.max(0, (img.offsetHeight * atZoom - box.clientHeight) / 2, img.offsetHeight * (atZoom - 1) / 2);
    position.current = { x: clamp(point.x, -maxX, maxX), y: clamp(point.y, -maxY, maxY) };
    const next = position.current;
    setPan(previous => previous.x === next.x && previous.y === next.y ? previous : next);
  };
  const zoomAt = (next: number, from: Point, to: Point = from) => {
    const rect = stage.current?.getBoundingClientRect();
    if (!rect) return;
    const z = clamp(next, minZoom, maxZoom);
    const ratio = z / scale.current;
    const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    place({ x: to.x - cx - (from.x - cx - position.current.x) * ratio,
      y: to.y - cy - (from.y - cy - position.current.y) * ratio }, z);
    scale.current = z;
    onZoom(z);
  };

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1);
      zoomAt(scale.current * Math.exp(-clamp(delta, -100, 100) * 0.0025), { x: event.clientX, y: event.clientY });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    const observer = new ResizeObserver(() => place(position.current, scale.current));
    observer.observe(element);
    return () => { element.removeEventListener('wheel', wheel); observer.disconnect(); };
  }, [minZoom, maxZoom, onZoom]);

  useEffect(() => { place(position.current, zoom); }, [zoom, src]);

  const points = () => {
    const [a, b] = [...pointers.current.values()];
    return a && b ? { center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      distance: Math.hypot(a.x - b.x, a.y - b.y) } : null;
  };
  return <div ref={stage} className="zoom-pan-stage" data-dragging={dragging}
    onPointerDown={event => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }}
    onPointerMove={event => {
      const previous = pointers.current.get(event.pointerId);
      if (!previous) return;
      const before = points();
      const current = { x: event.clientX, y: event.clientY };
      pointers.current.set(event.pointerId, current);
      const after = points();
      if (before && after && before.distance > 0) {
        zoomAt(scale.current * after.distance / before.distance, before.center, after.center);
      } else {
        place({ x: position.current.x + current.x - previous.x, y: position.current.y + current.y - previous.y }, scale.current);
      }
    }}
    onLostPointerCapture={event => {
      pointers.current.delete(event.pointerId);
      setDragging(pointers.current.size > 0);
    }}
    onPointerUp={event => { pointers.current.delete(event.pointerId); setDragging(pointers.current.size > 0); }}
    onPointerCancel={event => { pointers.current.delete(event.pointerId); setDragging(pointers.current.size > 0); }}>
    <img ref={image} src={src} alt={alt} draggable={false}
      style={{ width, transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }} />
  </div>;
}
