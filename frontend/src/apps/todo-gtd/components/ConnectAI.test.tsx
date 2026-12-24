// @vitest-environment jsdom
//
// Settings › Connect your AI: the status (which AI tools have called, and the day each
// last did, or waiting), the pick-your-AI tabs, and the agent link with its copy button;
// nothing else. The status follows a first call without a reload, when the window comes
// back into focus.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiTool, Session } from '../types';

const api = vi.hoisted(() => ({
  getSession: vi.fn(),
  getAiTools: vi.fn(),
  getAgentLink: vi.fn(),
  regenerateAgentLink: vi.fn(),
  starNudgeDone: vi.fn(),
}));
// A full mock: the real api.ts imports session.ts, which would bind to the real getSession.
vi.mock('../api', () => api);

import { bootstrap, resetSession } from '../session';
import { ConnectAI } from './ConnectAI';

const LINK = 'https://todo.example/link/TOKEN';
const SESSION: Session = {
  list_id: 7,
  state: 'active',
  email: null,
  verified: false,
  hosted: true,
  mail: true,
  caps: { todos: 200, projects: 20, areas: 10 },
  apps: ['todo', 'notes', 'projects'],
  ai_tools: [],
};
const tool = (name: string, days_ago: number | null = null, last_used: string | null = null): AiTool => ({
  name,
  days_ago,
  last_used: last_used ?? (days_ago === null ? null : '2026-11-02'),
});

describe('Connect your AI', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  async function show(session: Partial<Session> = {}) {
    resetSession();
    api.getSession.mockResolvedValue({ ...SESSION, ...session });
    await act(async () => {
      await bootstrap();
    });
    await act(async () => {
      root.render(<ConnectAI />);
    });
  }
  const status = () => host.querySelector('[role="status"]')!.textContent;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    api.getAgentLink.mockResolvedValue({ url: LINK, token: 'TOKEN' });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  describe('its status line', () => {
    /** The page's status for these tools, a string per line. */
    async function lines(...tools: AiTool[]) {
      await show({ ai_tools: tools });
      return [...host.querySelectorAll('[role="status"] li')].map((li) => li.textContent);
    }

    it('names the tool and the day it last called: today, yesterday, then the date', async () => {
      expect(await lines(tool('Claude', 0))).toEqual(['Claude connected · last used today']);
      expect(await lines(tool('Claude', 1))).toEqual(['Claude connected · last used yesterday']);
      expect(await lines(tool('Claude', 13, '2026-10-20'))).toEqual(['Claude connected · last used Oct 20, 2026']);
    });

    it('never shows a time', async () => {
      const text = (await lines(tool('Claude', 0), tool('Codex', 1), tool('Grok', 400, '2025-09-28'))).join(' ');
      expect(text).toContain('Sep 28, 2025');
      expect(text).not.toMatch(/\d:\d|\b[ap]m\b/i);
    });

    it('says only "connected" for a tool known from what it wrote before the record began', async () => {
      expect(await lines(tool('Grok'))).toEqual(['Grok connected']);
    });

    it('calls a tool that gave no name "An AI tool", and leaves it out once a named one exists', async () => {
      expect(await lines(tool('', 0))).toEqual(['An AI tool connected · last used today']);
      expect(await lines(tool('', 0), tool('Claude', 3, '2026-10-30'))).toEqual([
        'Claude connected · last used Oct 30, 2026',
      ]);
    });

    it('shows old links in amber and current tools in green, including the overflow', async () => {
      const old = { ...tool('Claude', 1), old_link: true };
      expect(await lines(old, tool('Codex', 0), tool('Grok'), { ...old, name: 'Cursor' }, tool('Jobs'))).toEqual([
        'Claude has the old link · last used yesterday. Add the new link to it.',
        'Codex connected · last used today',
        'Grok connected',
        'Also connected: Jobs',
        'Also on the old link: Cursor',
      ]);
      const rows = host.querySelectorAll('[role="status"] li');
      expect(rows[0].classList.contains('text-amber-800')).toBe(true);
      expect(rows[1].classList.contains('text-green-800')).toBe(true);
      expect(rows[3].classList.contains('text-green-800')).toBe(true);
      expect(rows[4].classList.contains('text-amber-800')).toBe(true);
      expect(await lines({ ...tool(''), old_link: true })).toEqual([
        'An AI tool has the old link. Add the new link to it.',
      ]);
    });

    it('gives the three latest callers a line each and the rest one line together', async () => {
      const many = ['Grok', 'ChatGPT', 'Cursor', 'vm-jobs'].map((name) => tool(name));
      expect(await lines(tool('Claude', 0), tool('Codex', 1), ...many)).toEqual([
        'Claude connected · last used today',
        'Codex connected · last used yesterday',
        'Grok connected',
        'Also connected: ChatGPT, Cursor, and vm-jobs',
      ]);
    });
  });

  it('holds the status, the link with its copy button and regenerate, and the steps for each AI', async () => {
    await show();
    expect(status()).toContain('Waiting for your AI. This turns green the first time it uses your link.');
    expect(host.textContent).toContain('Pick your AI');
    expect(host.querySelector<HTMLInputElement>('input[readonly]')!.value).toBe(LINK);
    expect(host.querySelector('button[aria-label="Copy the agent link"]')).not.toBeNull();
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Make a new link…')).toBe(true);
    // The walk-through travels with the link.
    expect(host.textContent).toContain('Watch how');
    const tabs = [...host.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
    expect(tabs).toEqual(['ChatGPT', 'Claude', 'Grok', 'Gemini', 'Claude Code', 'Codex', 'More']);
    expect(host.querySelector('[role="tabpanel"]')!.textContent).toContain(LINK);
    // Nothing of the other sections is here.
    for (const other of ['Your email', 'Capture link', 'Sign out', 'Time zone', 'Your apps']) {
      expect(host.textContent).not.toContain(other);
    }
  });

  it('says when the link stopped for lack of use, until a new one is made', async () => {
    await show();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await show({ enhanced_security: true, agent_link_expired: true, ai_tools: [tool('Claude', 0)] });
    api.getAiTools.mockResolvedValue({ ai_tools: [{ ...tool('Claude', 0), old_link: true }], star_nudge: false });
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('Your agent link stopped working');
    api.regenerateAgentLink.mockResolvedValue({ url: LINK + '2', token: 'TOKEN2' });
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    const again = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Make a new link…')!;
    await act(async () => again.click());
    vi.unstubAllGlobals();
    expect(api.getAiTools).toHaveBeenCalledTimes(1);
    expect(status()).toBe('Claude has the old link · last used today. Add the new link to it.');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('says which AI is connected, as text', async () => {
    const name = '<img src=x onerror=alert(1)>';
    await show({ ai_tools: [tool(name, 0), tool('Codex', 1)] });
    expect(status()).toBe(`${name} connected · last used todayCodex connected · last used yesterday`);
    expect(host.querySelector('[role="status"] img')).toBeNull();
  });

  it('follows the first call without a reload, when the window comes back into focus', async () => {
    await show();
    expect(api.getAiTools).not.toHaveBeenCalled();
    api.getAiTools.mockResolvedValue({ ai_tools: [tool('Claude', 0)], star_nudge: false });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(status()).toBe('Claude connected · last used today');
    expect(host.textContent).toContain('Add another AI');
    expect(api.getSession).toHaveBeenCalledTimes(1);
  });

  describe('the GitHub star line', () => {
    const star = () => host.querySelector('[role="note"]');
    beforeEach(() => api.starNudgeDone.mockResolvedValue({ star_nudge: false }));

    it('waits for an AI to connect, and for a server that still asks', async () => {
      await show({ star_nudge: true });
      expect(star()).toBeNull();
      await show({ ai_tools: [tool('Claude', 0)], star_nudge: false });
      expect(star()).toBeNull();
      await show({ ai_tools: [tool('Claude', 0)], star_nudge: true });
      expect(star()!.textContent).toContain('GTD Suite is open source.');
      expect(star()!.querySelector('a')!.getAttribute('href')).toBe('https://github.com/wwilson1017/gtd-suite');
    });

    it('closes for good with ×, and thanks a star', async () => {
      await show({ ai_tools: [tool('Claude', 0)], star_nudge: true });
      await act(async () => star()!.querySelector('button')!.click());
      expect(star()).toBeNull();
      expect(host.textContent).not.toContain('Thank you');
      expect(api.starNudgeDone).toHaveBeenCalledTimes(1);

      await show({ ai_tools: [tool('Claude', 0)], star_nudge: true });
      const link = star()!.querySelector('a')!;
      link.addEventListener('click', (e) => e.preventDefault());
      await act(async () => link.click());
      expect(star()).toBeNull();
      expect(host.textContent).toContain('Thank you');
      expect(api.starNudgeDone).toHaveBeenCalledTimes(2);
    });

    it('closes on a middle-click too, which opens the repo in a new tab', async () => {
      await show({ ai_tools: [tool('Claude', 0)], star_nudge: true });
      await act(async () =>
        star()!
          .querySelector('a')!
          .dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 })),
      );
      expect(star()).toBeNull();
      expect(api.starNudgeDone).toHaveBeenCalledTimes(1);
    });

    it('goes when another tab closed it, on the next focus', async () => {
      await show({ ai_tools: [tool('Claude', 0)], star_nudge: true });
      expect(star()).not.toBeNull();
      api.getAiTools.mockResolvedValue({ ai_tools: [tool('Claude', 0)], star_nudge: false });
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      expect(star()).toBeNull();
    });
  });
});
