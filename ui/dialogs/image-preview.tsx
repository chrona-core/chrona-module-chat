import { useEffect, useRef, useState } from 'react';
import { Button, Dialog, Stack } from '@chrona/web-ui';
import { Maximize, Minus, Plus } from 'lucide-react';
import { useTranslation } from '../../locale';

const minZoom = 0.5;
const maxZoom = 5;

export function ChatImagePreview({ src, name, container, onClose }: {
  src: string; name: string; container: HTMLElement | null; onClose: () => void;
}) {
  const t = useTranslation();
  const [zoom, setZoom] = useState(1);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const drag = useRef<{ pointer: number; x: number; y: number }>(undefined);
  function changeZoom(step: number) {
    setZoom(current => Math.max(minZoom, Math.min(maxZoom, current + step)));
  }
  useEffect(() => {
    if (!viewport) return;
    function wheel(event: WheelEvent) {
      if (!event.deltaY) return;
      event.preventDefault();
      changeZoom(event.deltaY < 0 ? 0.25 : -0.25);
    }
    viewport.addEventListener('wheel', wheel, { passive: false });
    return () => viewport.removeEventListener('wheel', wheel);
  }, [viewport]);
  return <Dialog open container={container} closeLabel={t('关闭弹窗')} title={name} onClose={onClose}>
    <Stack row>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={t('缩小')} disabled={zoom <= minZoom} onClick={() => changeZoom(-0.25)}><Minus /></Button>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={t('放大')} disabled={zoom >= maxZoom} onClick={() => changeZoom(0.25)}><Plus /></Button>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={t('适应窗口')} onClick={() => setZoom(1)}><Maximize /></Button>
      <output>{Math.round(zoom * 100)}%</output>
    </Stack>
    <div ref={setViewport} className="chat-preview-viewport" data-zoomed={zoom > 1 || undefined}
      onPointerDown={event => {
        if (event.pointerType !== 'mouse' || event.button !== 0 || zoom <= 1) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
      }}
      onPointerMove={event => {
        const previous = drag.current;
        if (previous?.pointer !== event.pointerId) return;
        event.currentTarget.scrollBy(previous.x - event.clientX, previous.y - event.clientY);
        drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
      }}
      onLostPointerCapture={() => { drag.current = undefined; }}>
      <img className="chat-preview-image" src={src} alt={name} draggable={false}
        style={{ width: `${zoom * 100}%`, maxHeight: `${zoom * 65}dvh` }} />
    </div>
  </Dialog>;
}
