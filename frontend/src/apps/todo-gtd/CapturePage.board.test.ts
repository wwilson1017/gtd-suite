// A project's capture link: `?board=<id>` names the project; anything else is the inbox.
import { describe, expect, it } from 'vitest';

import { boardFromUrl } from './CapturePage';

describe('boardFromUrl', () => {
  it('reads a project id', () => {
    expect(boardFromUrl('?board=42')).toBe('42');
    expect(boardFromUrl('?board=0000000000000001')).toBe('0000000000000001');
  });

  it('is the inbox without one, or with anything but a positive id', () => {
    for (const search of ['', '?x=1', '?board=', '?board=0', '?board=-1', '?board=1.5', '?board=Kitchen', '?board=1e3'])
      expect(boardFromUrl(search)).toBeNull();
  });
});
