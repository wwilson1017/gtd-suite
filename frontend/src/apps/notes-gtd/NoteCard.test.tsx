// @vitest-environment jsdom
//
// A grid card renders only the start of a long note: whole lines, so a checkbox
// there still ticks the right item in the full body, and the first tags.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NoteCard } from './NoteCard';
import type { Note } from './types';

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it('renders the start of a million-character note and the first twenty tags', () => {
  const body = '- [ ] first\n' + 'filler line\n'.repeat(80_000) + 'THE END';
  const tags = Array.from({ length: 30 }, (_, n) => `t${n}`);
  const note: Note = {
    id: 1,
    title: '',
    body,
    tags,
    color: '',
    pinned: false,
    status: 'active',
    version: 1,
    source: 'agent',
    source_client: null,
    edited_by: null,
    created_at: '2026-11-28T00:00:00Z',
    updated_at: '2026-11-28T00:00:00Z',
  };
  const onToggle = vi.fn();
  act(() => root.render(<NoteCard note={note} onOpen={() => {}} onToggle={onToggle} onChange={() => {}} />));
  expect(host.textContent).toContain('first');
  expect(host.textContent).not.toContain('THE END');
  expect(host.querySelectorAll('li').length).toBe(1);
  expect(host.textContent).toContain('#t19');
  expect(host.textContent).not.toContain('#t20');
  expect(host.textContent).toContain('+10 more');
  act(() => host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
  expect(onToggle).toHaveBeenCalledWith(0);
});
