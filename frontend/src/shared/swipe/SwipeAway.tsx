// A popup that a sideways swipe (or mouse drag) dismisses. It follows the finger; past
// SWIPE_AWAY_PX it goes, short of that it springs back. Taps reach the buttons inside, and
// vertical movement is left to the page's own scroll (`touch-pan-y`).
import { useRef, useState, type HTMLAttributes } from 'react';

/** How far sideways counts as throwing it away. */
export const SWIPE_AWAY_PX = 80;
/** Movement below this is a tap, not a drag. */
const SLOP_PX = 8;

interface Props extends HTMLAttributes<HTMLDivElement> {
  onDismiss: () => void;
}

export function SwipeAway({ onDismiss, className = '', style, children, ...rest }: Props) {
  const [dx, setDx] = useState(0);
  const start = useRef<{ id: number; x: number; y: number } | null>(null);
  const dragging = useRef(false);

  const end = (dismiss: boolean) => {
    start.current = null;
    setDx(0);
    if (dismiss) onDismiss();
  };

  return (
    <div
      {...rest}
      className={`touch-pan-y ${className}`}
      style={{
        ...style,
        transform: dx ? `translateX(${dx}px)` : undefined,
        opacity: dx ? Math.max(0.3, 1 - Math.abs(dx) / (SWIPE_AWAY_PX * 3)) : undefined,
        transition: dx ? 'none' : 'transform 150ms, opacity 150ms',
      }}
      onPointerDown={(e) => {
        if (start.current || e.button !== 0) return;
        dragging.current = false;
        start.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
      }}
      onPointerMove={(e) => {
        const from = start.current;
        if (!from || from.id !== e.pointerId) return;
        // A mouse released outside before the drag began never sent its pointerup here.
        if (e.buttons === 0) return end(false);
        const moved = e.clientX - from.x;
        if (!dragging.current) {
          if (Math.abs(moved) < SLOP_PX || Math.abs(moved) < Math.abs(e.clientY - from.y)) return;
          dragging.current = true;
          // Captured only once it is a drag, so a plain tap still clicks the button under it.
          e.currentTarget.setPointerCapture?.(e.pointerId);
        }
        setDx(moved);
      }}
      onPointerUp={(e) => {
        const from = start.current;
        if (from?.id !== e.pointerId) return;
        end(dragging.current && Math.abs(e.clientX - from.x) >= SWIPE_AWAY_PX);
      }}
      onPointerCancel={(e) => {
        if (start.current?.id === e.pointerId) end(false);
      }}
      onClickCapture={(e) => {
        // The click that ends a drag must not press Undo. A keyboard press (detail 0) always counts.
        if (!dragging.current || e.detail === 0) return;
        dragging.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {children}
    </div>
  );
}
