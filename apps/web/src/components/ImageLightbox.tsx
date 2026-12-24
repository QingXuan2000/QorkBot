import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Minus, Plus, X } from 'lucide-react';
import { ZoomPanStage } from './ZoomPanStage';

type ImageItem = { src: string; alt: string };

export function LightboxImage({ src, alt = '', className }: { src: string; alt?: string; className?: string }) {
  const [loadedSrc, setLoadedSrc] = useState<string>();
  return <img src={src} alt={alt}
    className={`lightbox-image ${className ?? ''} ${loadedSrc === src ? 'page-content-enter' : 'image-pending'}`}
    data-lightbox-src={src} data-lightbox-alt={alt} role="button" tabIndex={0}
    aria-label={alt ? '放大图片：' + alt : '放大图片'} loading="lazy"
    onLoad={() => setLoadedSrc(src)} onError={() => setLoadedSrc(src)}
    onKeyDown={event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.currentTarget.click();
    }} />;
}

function ImageViewer({ images, initialIndex, onClose }: { images: ImageItem[]; initialIndex: number; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState(initialIndex);
  const [zoom, setZoom] = useState(1);
  const image = images[index];

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);

  const move = (delta: number) => {
    setIndex(i => (i + delta + images.length) % images.length);
    setZoom(1);
  };
  const changeZoom = (delta: number) => {
    setZoom(z => Math.max(1, Math.min(4, z + delta)));
  };

  if (!image) return null;
  return createPortal(<dialog ref={dialog} className="image-viewer" aria-label="图片预览"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onKeyDown={event => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault(); move(event.key === 'ArrowLeft' ? -1 : 1);
      } else if (event.key === '+' || event.key === '-') {
        event.preventDefault(); changeZoom(event.key === '+' ? 0.5 : -0.5);
      }
    }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="image-viewer-toolbar">
      <span className="image-viewer-title">{image.alt || '图片预览'}{images.length > 1 ? ' · ' + (index + 1) + ' / ' + images.length : ''}</span>
      <button type="button" onClick={() => changeZoom(-0.5)} disabled={zoom <= 1} aria-label="缩小"><Minus size={18} /></button>
      <button type="button" onClick={() => setZoom(1)} aria-label="重置缩放">{Math.round(zoom * 100)}%</button>
      <button type="button" onClick={() => changeZoom(0.5)} disabled={zoom >= 4} aria-label="放大"><Plus size={18} /></button>
      <button type="button" onClick={onClose} aria-label="关闭图片预览"><X size={20} /></button>
    </div>
    <div className="image-viewer-stage">
      {images.length > 1 && <button className="image-viewer-prev" type="button" onClick={() => move(-1)} aria-label="上一张"><ChevronLeft /></button>}
      <ZoomPanStage key={image.src} src={image.src} alt={image.alt} zoom={zoom} onZoom={setZoom} />
      {images.length > 1 && <button className="image-viewer-next" type="button" onClick={() => move(1)} aria-label="下一张"><ChevronRight /></button>}
    </div>
  </dialog>, document.body);
}

export function ImageLightboxScope({ children }: { children: ReactNode }) {
  const [images, setImages] = useState<ImageItem[]>([]);
  const [index, setIndex] = useState(0);
  const trigger = useRef<HTMLElement | null>(null);
  const close = () => {
    setImages([]);
    const previous = trigger.current;
    requestAnimationFrame(() => previous?.focus());
  };
  return <div className="lightbox-scope" onClick={event => {
    if (!(event.target instanceof Element)) return;
    const image = event.target.closest<HTMLElement>('[data-lightbox-src]');
    if (!image) return;
    event.preventDefault();
    const row = image.closest('.message-row');
    const group = row ? [...row.querySelectorAll<HTMLElement>('[data-lightbox-src]')] : [image];
    trigger.current = image;
    setIndex(Math.max(0, group.indexOf(image)));
    setImages(group.map(item => ({ src: item.dataset.lightboxSrc ?? '', alt: item.dataset.lightboxAlt ?? '' })));
  }}>
    {children}
    {images.length > 0 && <ImageViewer images={images} initialIndex={index} onClose={close} />}
  </div>;
}
