// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SWIPE_AWAY_PX, SwipeAway } from './SwipeAway';

let root: Root;
let box: HTMLDivElement;
const dismiss = vi.fn();
const press = vi.fn();

beforeEach(() => {
  dismiss.mockReset();
  press.mockReset();
  box = document.body.appendChild(document.createElement('div'));
  root = createRoot(box);
  act(() =>
    root.render(
      <SwipeAway onDismiss={dismiss}>
        <button type="button" onClick={press}>
          Undo?
        </button>
      </SwipeAway>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  box.remove();
});

const button = () => box.querySelector('button')!;
const fire = (type: string, x: number, y = 0, buttons = 1) =>
  act(() => {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, buttons, detail: 1 });
    Object.defineProperty(e, 'pointerId', { value: 1 });
    button().dispatchEvent(e);
  });
const drag = (x: number, y = 0) => {
  fire('pointerdown', 0);
  fire('pointermove', x, y);
  fire('pointerup', x, y, 0);
};

it('goes when swiped far enough, either way', () => {
  drag(SWIPE_AWAY_PX);
  drag(-SWIPE_AWAY_PX);
  expect(dismiss).toHaveBeenCalledTimes(2);
});

it('springs back from a short swipe, which does not press the button it began on', () => {
  drag(SWIPE_AWAY_PX - 1);
  fire('click', SWIPE_AWAY_PX - 1);
  expect(dismiss).not.toHaveBeenCalled();
  expect(press).not.toHaveBeenCalled();
  expect((box.firstElementChild as HTMLElement).style.transform).toBe('');
});

it('leaves taps and vertical movement alone', () => {
  drag(SWIPE_AWAY_PX, SWIPE_AWAY_PX * 2);
  expect(dismiss).not.toHaveBeenCalled();
  drag(2);
  fire('click', 2);
  expect(press).toHaveBeenCalledTimes(1);
});
