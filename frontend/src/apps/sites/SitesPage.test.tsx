// @vitest-environment jsdom
//
// The Sites home page: the account's pages and short links with their caps, the
// new-page form (pasted or from a file), replacing a page's content, taking one down, deleting after a confirm,
// and short links held back while their cap is 0.
import { act } from 'react';
import { NO_OFFERS } from '../../plans/features';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../todo-gtd/types';
import type { Site, SiteCaps } from './types';

// The account card asks what the server offers.
const todoApi = vi.hoisted(() => ({
  getSession: vi.fn(),
  getConfig: vi.fn(async () => ({ ...NO_OFFERS })),
}));
vi.mock('../todo-gtd/api', () => todoApi);
const api = vi.hoisted(() => ({
  listSiteVersions: vi.fn(),
  getSiteVersion: vi.fn(),
  restoreSiteVersion: vi.fn(),
  readSiteData: vi.fn(),
  readSiteViews: vi.fn(),
  clearSiteData: vi.fn(),
  updateSiteRecord: vi.fn(),
  removeSiteRecord: vi.fn(),
  listSites: vi.fn(),
  copySite: vi.fn(),
  createPage: vi.fn(),
  createLink: vi.fn(),
  updateSite: vi.fn(),
  checkShortName: vi.fn(),
  deleteSite: vi.fn(),
}));
vi.mock('./api', () => api);

import { flushDrafts, resetDrafts } from '../../shared/autosave/useDraft';
import { bootstrap, resetSession } from '../todo-gtd/session';
import { SitesPage } from './SitesPage';

const SESSION: Session = {
  list_id: 7,
  state: 'active',
  email: null,
  verified: false,
  hosted: true,
  mail: true,
  caps: { todos: 200, projects: 20, areas: 10 },
  apps: ['sites'],
};
const PAGE: Site = {
  id: 3,
  kind: 'page',
  code: 'k7Qm2xPa9R',
  name: 'menu',
  title: 'Lunch menu',
  format: 'markdown',
  bytes: 2048,
  status: 'published',
  address: 'https://sites.example/menu-k7Qm2xPa9R',
  source: 'agent',
  source_client: 'Claude',
  created_at: '2026-10-12T15:00:00.000Z',
  updated_at: '2026-10-12T15:00:00.000Z',
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function show(session: Partial<Session> = {}, sites: Site[] = [PAGE], caps: SiteCaps = { pages: 5, links: 0 }) {
  resetSession();
  todoApi.getSession.mockResolvedValue({ ...SESSION, ...session });
  await act(async () => {
    await bootstrap();
  });
  api.listSites.mockResolvedValue({ sites, caps });
  await act(async () => {
    root.render(
      <MemoryRouter>
        <SitesPage />
      </MemoryRouter>,
    );
  });
}

const button = (label: string) => {
  const found = [...host.querySelectorAll('button')].find((b) => b.textContent === label);
  if (!found) throw new Error(`no "${label}" button in ${JSON.stringify(host.textContent)}`);
  return found;
};

function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.unstubAllGlobals();
});

describe('Sites', () => {
  const old = {
    version: 1,
    layout: 'body',
    available: true,
    title: 'Old title',
    format: 'html',
    bytes: 50,
    by: 'you',
    at: '2026-11-01T12:00:00.000Z',
    current: false,
  };
  const current = { ...old, version: 2, title: 'New title', by: 'Writer', current: true };

  it("lists a page's versions, shows an old one as text, and restores after confirmation", async () => {
    api.listSiteVersions.mockResolvedValue({ versions: [current, old] });
    const content = '<b>old</b><script>window.x=1</script>';
    api.getSiteVersion.mockResolvedValue({ ...old, content });
    api.restoreSiteVersion.mockResolvedValue({ ...PAGE, version: 3 });
    await show({}, [{ ...PAGE, version: 2 }]);
    expect(api.listSiteVersions).not.toHaveBeenCalled();
    await act(async () => button('History · v2').click());
    expect(api.listSiteVersions).toHaveBeenCalledWith(3);
    expect(host.textContent).toContain('v2 · New title · Writer');
    expect(host.textContent).toContain('v1 · Old title · you');
    expect(host.textContent).toContain('Keeps the newest 20 earlier versions, up to 6 MB a page.');
    expect([...host.querySelectorAll('button')].filter((b) => b.textContent === 'Restore')).toHaveLength(1);
    await act(async () => button('View source').click());
    expect(api.getSiteVersion).toHaveBeenCalledWith(3, 1);
    expect(host.querySelector('pre')?.textContent).toBe(content);
    expect(host.querySelector('pre b')).toBeNull();
    expect(host.querySelector('pre script')).toBeNull();
    expect(host.querySelector('iframe')).toBeNull();
    vi.stubGlobal(
      'confirm',
      vi.fn(() => false),
    );
    await act(async () => button('Restore').click());
    expect(api.restoreSiteVersion).not.toHaveBeenCalled();
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    api.listSites.mockResolvedValue({ sites: [{ ...PAGE, version: 3 }], caps: { pages: 5, links: 0 } });
    await act(async () => button('Restore').click());
    expect(api.restoreSiteVersion).toHaveBeenCalledWith(3, 1);
    expect(api.listSites).toHaveBeenCalledTimes(2);
    expect(api.listSiteVersions).toHaveBeenCalledTimes(2);
    expect(button('History · v3')).toBeDefined();
    expect(host.querySelector('pre')).toBeNull();
  });

  it('reloads open history when the page version changes and shows load failures', async () => {
    api.listSiteVersions.mockRejectedValueOnce(new Error('network'));
    await show({}, [{ ...PAGE, version: 1 }]);
    await act(async () => button('History · v1').click());
    expect(host.querySelector('[role=alert]')).not.toBeNull();
    api.listSiteVersions.mockResolvedValue({ versions: [current] });
    api.updateSite.mockResolvedValue({ ...PAGE, version: 2 });
    api.listSites.mockResolvedValue({ sites: [{ ...PAGE, version: 2 }], caps: { pages: 5, links: 0 } });
    await act(async () => button('Take down').click());
    expect(api.listSiteVersions).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('v2 · New title');
    expect(host.querySelector('[role=alert]')).toBeNull();
  });

  it('says so when a folder has not finished its first upload', async () => {
    api.listSiteVersions.mockResolvedValue({ versions: [] });
    await show({}, [{ ...PAGE, version: 1, file_count: 0 }]);
    await act(async () => button('History · v1').click());
    expect(host.textContent).toContain('Nothing published yet.');
    expect(host.textContent).not.toContain('Loading history');
    api.listSiteVersions.mockResolvedValue({ versions: [{ ...current, version: 1 }] });
    api.updateSite.mockResolvedValue({ ...PAGE, version: 1 });
    api.listSites.mockResolvedValue({
      sites: [{ ...PAGE, version: 1, file_count: 2 }],
      caps: { pages: 5, links: 0 },
    });
    await act(async () => button('Take down').click());
    expect(host.textContent).toContain('v1 · New title');
  });

  it('only offers restore for folder versions whose files are kept and never shows source for them', async () => {
    const folder = { ...old, layout: 'files', format: '', file_count: 2 };
    const gone = { ...folder, available: false, file_count: 1 };
    api.listSiteVersions.mockResolvedValue({
      versions: [{ ...current, version: 3 }, { ...folder, version: 2 }, gone],
    });
    await show({}, [{ ...PAGE, version: 3 }]);
    await act(async () => button('History · v3').click());
    expect(host.textContent).toContain('2 files');
    expect(host.textContent).toContain('1 file · files no longer kept');
    expect(host.textContent).not.toContain('View source');
    expect([...host.querySelectorAll('button')].filter((b) => b.textContent === 'Restore')).toHaveLength(1);
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    await act(async () => button('Restore').click());
    expect(api.restoreSiteVersion).toHaveBeenCalledWith(3, 2);
  });

  it('loads daily views on demand and offers only the returned ranges', async () => {
    await show();
    expect(api.readSiteViews).not.toHaveBeenCalled();
    const month = Array.from({ length: 30 }, (_, i) => ({
      day: `2026-10-${String(i + 1).padStart(2, '0')}`,
      views: i === 29 ? 2 : 0,
    }));
    const ranges = [7, 30, 90];
    api.readSiteViews.mockResolvedValue({ days: 30, ranges, in_range: 2, by_day: month });
    await act(async () => button('Views by day').click());
    expect(api.readSiteViews).toHaveBeenCalledWith(PAGE.id, 30);
    expect(host.textContent).toContain('2 views in the last 30 days');
    expect(host.textContent).not.toContain('all time');
    expect(host.textContent).not.toContain('A year');
    expect(button('90 days').getAttribute('aria-pressed')).toBe('false');
    expect(host.querySelector('[title="2026-10-30: 2 views"]')).not.toBeNull();
    expect(host.querySelectorAll('table.sr-only tbody tr')).toHaveLength(30);
    api.readSiteViews.mockResolvedValue({ days: 7, ranges, in_range: 2, by_day: month.slice(23) });
    await act(async () => button('7 days').click());
    expect(api.readSiteViews).toHaveBeenLastCalledWith(PAGE.id, 7);
    expect(host.textContent).toContain('in the last 7 days');
    await act(async () => button('Views by day').click());
    expect(host.textContent).not.toContain('in the last 7 days');
  });

  it('shows the year and all-time count for a link when offered', async () => {
    const link: Site = { ...PAGE, id: 4, kind: 'link', target: 'https://example.com', views: 3 };
    await show({}, [link], { pages: 5, links: 5 });
    const ranges = [7, 30, 90, 365];
    api.readSiteViews.mockResolvedValue({ days: 30, ranges, in_range: 1, total: 3, by_day: [] });
    await act(async () => button('Views by day').click());
    expect(host.textContent).toContain('1 view in the last 30 days · 3 views all time');
    api.readSiteViews.mockResolvedValue({ days: 365, ranges, in_range: 4, total: 4, by_day: [] });
    await act(async () => button('A year').click());
    expect(api.readSiteViews).toHaveBeenLastCalledWith(link.id, 365);
    expect(host.textContent).toContain('4 views in the last year · 4 views all time');
  });

  it('sets and clears an owner expiry independently of the trial', async () => {
    await show({}, [{ ...PAGE, expires_at: '2999-01-01T00:00:00Z' }]);
    const select = () => host.querySelector<HTMLSelectElement>('select[aria-label="Expiry"]')!;
    const change = (value: string) =>
      act(async () => {
        select().value = value;
        select().dispatchEvent(new Event('change', { bubbles: true }));
      });
    expect(Array.from(select().options, (option) => option.value)).toEqual(['', '1h', '1d', '7d', '30d']);
    api.listSites.mockResolvedValue({
      sites: [{ ...PAGE, owner_expires_at: '2999-01-01T00:00:00Z' }],
      caps: { pages: 5, links: 0 },
    });
    await change('7d');
    expect(api.updateSite).toHaveBeenLastCalledWith(3, { expires: '7d' });
    expect(host.textContent).toContain(' · Expires ');
    expect(select().querySelector('option[value="never"]')).not.toBeNull();
    await change('never');
    expect(api.updateSite).toHaveBeenLastCalledWith(3, { expires: '' });
  });

  it('switches an open link to Expired and offers to put it back up', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-11T12:00:00Z'));
      await show({}, [{ ...PAGE, kind: 'link', owner_expires_at: '2026-11-11T12:00:30Z' }]);
      expect(button('Take down')).toBeDefined();
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(host.textContent).toContain('Expired ');
      expect(host.querySelector('select[aria-label="Expiry"]')).toBeNull();
      await act(async () => button('Put back up').click());
      expect(api.updateSite).toHaveBeenCalledWith(3, { status: 'published' });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['published', 'unpublished'] as const)('duplicates a %s page and shows its new address', async (status) => {
    await show({}, [{ ...PAGE, status }]);
    const copy = { ...PAGE, id: 4, code: 'P2xR8sLm4Q', address: 'https://sites.example/menu-P2xR8sLm4Q', status };
    api.copySite.mockResolvedValue(copy);
    await act(async () => {
      button('Duplicate').click();
    });
    expect(api.copySite).toHaveBeenCalledWith(PAGE.id);
    expect(api.listSites).toHaveBeenCalledTimes(2);
    const banner = host.querySelector('[role=status]');
    expect(banner?.textContent).toContain(copy.address);
    expect(banner?.textContent).toContain(status === 'published' ? 'Published at' : 'Copied, taken down:');
  });

  it('hides Duplicate for links and pages taken down by the operator', async () => {
    await show({}, [
      { ...PAGE, kind: 'link', target: 'https://example.com' },
      { ...PAGE, id: 5, suspended_at: PAGE.created_at },
    ]);
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Duplicate')).toBe(false);
  });

  it('clears an earlier copy banner when the next duplicate fails', async () => {
    await show();
    api.copySite.mockResolvedValueOnce({ ...PAGE, id: 4, address: 'https://sites.example/menu-P2xR8sLm4Q' });
    await act(async () => {
      button('Duplicate').click();
    });
    expect(host.querySelector('[role=status]')).not.toBeNull();
    api.copySite.mockRejectedValueOnce(new Error('cap reached'));
    await act(async () => {
      button('Duplicate').click();
    });
    expect(host.querySelector('[role=alert]')?.textContent).toContain('cap reached');
    expect(host.querySelector('[role=status]')).toBeNull();
  });

  it('shows a failed duplicate without a success banner or reload', async () => {
    await show();
    api.copySite.mockRejectedValue(new Error('cap reached'));
    await act(async () => {
      button('Duplicate').click();
    });
    expect(host.querySelector('[role=alert]')?.textContent).toContain('cap reached');
    expect(host.querySelector('[role=status]')).toBeNull();
    expect(api.listSites).toHaveBeenCalledTimes(1);
    expect(button('Duplicate').disabled).toBe(false);
  });

  it('shows when an unconfirmed site comes down and links to email confirmation', async () => {
    const now = Date.parse('2026-11-15T12:00:00Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await show({}, [{ ...PAGE, expires_at: '2026-11-22T12:00:00Z' }]);
      expect(host.textContent).toContain('Comes down in 7 days');
      expect(
        [...host.querySelectorAll('a')].some(
          (a) => a.getAttribute('href') === '/app/connect/email' && a.textContent === 'confirm your email',
        ),
      ).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it('sends an optional short name from the new-link form', async () => {
    await show({ verified: true }, [], { pages: 500, links: 500 });
    api.createLink.mockResolvedValue({
      ...PAGE,
      kind: 'link',
      short_name: 'vancouver',
      address: 'https://ss.example/vancouver',
    });
    await act(async () => {
      type(host.querySelector<HTMLInputElement>('input[type=url]')!, 'https://example.com');
      type(host.querySelector<HTMLInputElement>('input[placeholder=vancouver]')!, 'vancouver');
    });
    await act(async () => {
      button('Make a short link').click();
    });
    expect(api.createLink).toHaveBeenCalledWith({
      url: 'https://example.com',
      name: undefined,
      short_name: 'vancouver',
    });
    expect(host.querySelector('[role=status]')?.textContent).toContain('https://ss.example/vancouver');
  });

  it('opens the Super Short panel under its button with a made-up name, checks a typed one, and claims it', async () => {
    await show({}, [PAGE, { ...PAGE, id: 4, short_name: 'jobs' }], { pages: 5, links: 0, short_names: 100 });
    api.checkShortName.mockImplementation(async (_id: number, name?: string) =>
      name === undefined
        ? { name: 'k7mx', free: true }
        : name === 'menu'
          ? { name, free: false, why: 'That short name is already taken' }
          : name === 'app'
            ? { name, free: false, why: 'That short name is reserved' }
            : { name, free: true },
    );
    api.updateSite.mockResolvedValue({ ...PAGE, short_name: 'menu2' });
    const open = () => button('Super Short URL▾');
    await act(async () => {
      open().click();
    });
    // The button stays, marked open; the panel holds a made-up name and the account's count.
    expect(open().getAttribute('aria-expanded')).toBe('true');
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Short name"]')!;
    expect(input.value).toBe('k7mx');
    expect(host.textContent).toContain('✓ Available');
    expect(host.textContent).toContain('1 of 100 used');
    // Three letters are too short, but the panel still asks, so a reserved word says so.
    await act(async () => {
      type(input, 'app');
    });
    expect(host.textContent).toContain('That short name is reserved');
    await act(async () => {
      type(input, 'Me nu!');
    });
    expect(input.value).toBe('menu');
    expect(api.checkShortName).toHaveBeenLastCalledWith(PAGE.id, 'menu');
    expect(host.textContent).toContain('That short name is already taken');
    expect(button('Claim it').disabled).toBe(true);
    await act(async () => {
      type(input, 'menu2');
    });
    await act(async () => {
      button('Claim it').click();
    });
    expect(api.updateSite).toHaveBeenCalledWith(PAGE.id, { short_name: 'menu2' });
    expect(host.querySelector('input[aria-label="Short name"]')).toBeNull();
  });

  it('asks again when a claim is refused, so the hint says why', async () => {
    await show({}, [PAGE]);
    api.checkShortName
      .mockResolvedValueOnce({ name: 'k7mx', free: true })
      .mockResolvedValueOnce({ name: 'k7mx', free: false, why: 'That short name is already taken' });
    api.updateSite.mockRejectedValue(new Error('taken'));
    await act(async () => {
      button('Super Short URL▾').click();
    });
    await act(async () => {
      button('Claim it').click();
    });
    expect(api.checkShortName).toHaveBeenLastCalledWith(PAGE.id, 'k7mx');
    expect(host.textContent).toContain('That short name is already taken');
    expect(button('Claim it').disabled).toBe(true);
  });

  it('frees a Super Short URL after an inline yes', async () => {
    const short = { ...PAGE, short_name: 'k7mx', short_address: 'https://ss.example/k7mx' };
    await show({}, [short]);
    api.updateSite.mockResolvedValue(PAGE);
    expect(host.textContent).toContain('ss.example/k7mx');
    button('Change Super Short URL▾');
    await act(async () => {
      button('Free').click();
    });
    expect(api.updateSite).not.toHaveBeenCalled();
    await act(async () => {
      button('Free it').click();
    });
    expect(api.updateSite).toHaveBeenCalledWith(PAGE.id, { short_name: '' });
  });

  it('sets the data mode with the shared exposure warning, reads and clears records', async () => {
    await show({}, [{ ...PAGE, data: 'collect', records: 2 }]);
    api.updateSite.mockResolvedValue({ ...PAGE, data: 'shared' });
    await act(async () => {
      button('Data collect · 2 records').click();
    });
    expect(host.textContent).toContain('including visitor records sent while Collect was on');
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Data mode"]')!;
    vi.stubGlobal(
      'confirm',
      vi.fn(() => false),
    );
    const change = async (value: string) =>
      act(async () => {
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    await change('shared');
    expect(api.updateSite).not.toHaveBeenCalled();
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    await change('shared');
    expect(api.updateSite).toHaveBeenLastCalledWith(PAGE.id, { data: 'shared' });
    await change('off');
    expect(api.updateSite).toHaveBeenLastCalledWith(PAGE.id, { data: 'off' });
    const newest = { id: 9, by: 'visitor', at: '2026-11-10T12:00:00Z', data: { answer: '<script>private</script>' } };
    const oldest = { id: 7, by: 'owner', at: '2026-11-09T12:00:00Z', data: { ack: true } };
    api.readSiteData
      .mockResolvedValueOnce({ records: [newest], next: 9, more: true })
      .mockResolvedValueOnce({ records: [oldest], next: 7, more: false });
    await act(async () => {
      button('Records').click();
    });
    expect(host.querySelector('pre')?.textContent).toBe(JSON.stringify(newest.data, null, 2));
    expect(host.querySelector('li script')).toBeNull();
    await act(async () => {
      button('Older records').click();
    });
    expect(api.readSiteData).toHaveBeenLastCalledWith(PAGE.id, 9);
    expect([...host.querySelectorAll('pre')].map((p) => p.textContent)).toEqual([
      JSON.stringify(newest.data, null, 2),
      JSON.stringify(oldest.data, null, 2),
    ]);
    vi.stubGlobal(
      'confirm',
      vi.fn(() => false),
    );
    await act(async () => {
      button('Clear all').click();
    });
    expect(api.clearSiteData).not.toHaveBeenCalled();
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    api.clearSiteData.mockResolvedValue(undefined);
    await act(async () => {
      button('Clear all').click();
    });
    expect(api.clearSiteData).toHaveBeenCalledWith(PAGE.id);
    expect(host.querySelectorAll('pre').length).toBe(0);
    expect(host.textContent).toContain('No records yet.');
  });

  it('edits an owner record and removes a record after a confirm', async () => {
    await show({}, [{ ...PAGE, records: 2 }]);
    const owner = { id: 7, by: 'owner', at: 'then', data: { ack: true } };
    const visitor = { id: 9, by: 'visitor', at: 'then', data: { answer: 'yes' } };
    api.readSiteData.mockResolvedValue({ records: [owner, visitor], next: 7, more: false });
    const click = async (label: string) =>
      act(async () => {
        button(label).click();
      });
    const buttons = (label: string) => [...host.querySelectorAll('button')].filter((b) => b.textContent === label);
    const editor = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Record JSON"]');
    await click('Data off · 2 records');
    await click('Records');
    expect(buttons('Edit')).toHaveLength(1);
    expect(buttons('Remove')).toHaveLength(2);
    await click('Edit');
    expect(editor()?.value).toBe(JSON.stringify(owner.data, null, 2));
    await act(async () => {
      type(editor()!, 'not json');
    });
    await click('Save');
    expect(host.querySelector('[role=alert]')?.textContent).toContain('not valid JSON');
    expect(api.updateSiteRecord).not.toHaveBeenCalled();
    for (const bad of ['{"n":1e400}', '{"nested":{"n":1e400}}', 'null', '[]', '42']) {
      await act(async () => {
        type(editor()!, bad);
      });
      await click('Save');
      expect(host.querySelector('[role=alert]')?.textContent).toContain('JSON object with finite numbers');
      expect(api.updateSiteRecord).not.toHaveBeenCalled();
    }
    await act(async () => {
      type(editor()!, '{"items":[{"n":9007199254740993}]}');
    });
    await click('Save');
    expect(host.querySelector('[role=alert]')?.textContent).toContain('number too large to edit here safely');
    expect(api.updateSiteRecord).not.toHaveBeenCalled();
    expect(editor()?.value).toContain('9007199254740993');
    await act(async () => {
      type(editor()!, '{"ack":false}');
    });
    api.updateSiteRecord.mockResolvedValue({ id: 7, at: 'then', updated: 'now' });
    await click('Save');
    expect(api.updateSiteRecord).toHaveBeenCalledWith(PAGE.id, 7, { ack: false });
    expect(editor()).toBeNull();
    expect(host.querySelector('pre')?.textContent).toBe(JSON.stringify({ ack: false }, null, 2));
    expect(host.textContent).toContain('updated now');
    await click('Edit');
    await click('Records');
    expect(editor()).toBeNull();
    await click('Edit');
    await click('Cancel');
    expect(editor()).toBeNull();

    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    await act(async () => {
      buttons('Remove')[1].click();
    });
    expect(confirm).toHaveBeenCalledWith('Remove record #9? It cannot be brought back.');
    expect(api.removeSiteRecord).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    api.removeSiteRecord.mockResolvedValue(undefined);
    api.listSites.mockResolvedValueOnce({ sites: [{ ...PAGE, records: 1 }], caps: { pages: 5, links: 0 } });
    const loads = api.listSites.mock.calls.length;
    await act(async () => {
      buttons('Remove')[1].click();
    });
    expect(api.removeSiteRecord).toHaveBeenCalledWith(PAGE.id, 9);
    expect(host.textContent).not.toContain('#9');
    expect(host.textContent).toContain('Data off · 1 record');
    expect(api.listSites).toHaveBeenCalledTimes(loads + 1);

    await click('Edit');
    await click('Remove');
    expect(editor()).toBeNull();
    expect(host.textContent).toContain('No records yet.');
    await click('Records');
    await click('Edit');
    api.clearSiteData.mockResolvedValue(undefined);
    await click('Clear all');
    expect(editor()).toBeNull();
    expect(host.textContent).toContain('No records yet.');
  });

  it.each([2 ** 60, Infinity])('refuses to edit an unsafe integer parsed as %s', async (order) => {
    await show({}, [{ ...PAGE, records: 2 }]);
    const owner = { id: 7, by: 'owner', at: 'then', data: { status: 'new', items: [{ order }] } };
    api.readSiteData.mockResolvedValue({ records: [owner], next: 7, more: false });
    for (const label of ['Data off · 2 records', 'Records', 'Edit']) {
      await act(async () => {
        button(label).click();
      });
    }
    expect(host.querySelector('textarea[aria-label="Record JSON"]')).toBeNull();
    expect(host.querySelector('[role=alert]')?.textContent).toContain('number too large to edit here safely');
  });

  it('does not call a page empty while older records remain', async () => {
    await show({}, [{ ...PAGE, records: 2 }]);
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    const newest = { id: 8, by: 'visitor', at: 'now', data: { answer: 'yes' } };
    const oldest = { id: 2, by: 'owner', at: 'then', data: { ack: true } };
    api.readSiteData
      .mockResolvedValueOnce({ records: [newest], next: 8, more: true })
      .mockResolvedValueOnce({ records: [oldest], next: 2, more: false });
    api.removeSiteRecord.mockResolvedValue(undefined);
    const click = (label: string) =>
      act(async () => {
        button(label).click();
      });
    await click('Data off · 2 records');
    await click('Records');
    await click('Remove');
    expect(host.textContent).not.toContain('#8');
    expect(host.textContent).not.toContain('No records yet.');
    await click('Older records');
    expect(api.readSiteData).toHaveBeenLastCalledWith(PAGE.id, 8);
    expect(host.textContent).toContain('#2');
    await click('Remove');
    expect(host.textContent).toContain('No records yet.');
  });

  it('downloads every page of data using the before cursor', async () => {
    await show({}, [{ ...PAGE, records: 2 }]);
    const newest = { id: 8, by: 'visitor', at: 'now', data: { answer: 'yes' } };
    const oldest = { id: 2, by: 'owner', at: 'then', data: { ack: true } };
    api.readSiteData
      .mockResolvedValueOnce({ records: [newest], next: 8, more: true })
      .mockResolvedValueOnce({ records: [oldest], next: 2, more: false });
    const makeUrl = vi.fn<(blob: Blob) => string>(() => 'blob:download');
    vi.stubGlobal('URL', { createObjectURL: makeUrl, revokeObjectURL: vi.fn() });
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await act(async () => {
      button('Data off · 2 records').click();
    });
    await act(async () => {
      button('Download JSON').click();
    });
    expect(api.readSiteData).toHaveBeenNthCalledWith(1, PAGE.id, undefined);
    expect(api.readSiteData).toHaveBeenNthCalledWith(2, PAGE.id, 8);
    expect(JSON.parse(await makeUrl.mock.calls[0][0].text())).toEqual([newest, oldest]);
    expect(clicked).toHaveBeenCalledOnce();
    clicked.mockRestore();
  });

  it('lists the pages with their addresses and the caps', async () => {
    await show();
    expect(host.textContent).toContain('Lunch menu');
    expect(host.textContent).toContain('1 of 5');
    expect(host.textContent).toContain('No short links yet.');
    expect(host.textContent).not.toContain('0 of 0'); // no links until the email is confirmed
    const a = host.querySelector<HTMLAnchorElement>('a[href="https://sites.example/menu-k7Qm2xPa9R"]')!;
    expect(a.target).toBe('_blank');
    expect(a.rel).toContain('noopener');
  });

  it('files a page and finds it by folder and by words', async () => {
    const filed = { ...PAGE, id: 9, title: 'Board pack', note: 'For Dana, Hauptstraße', folder: 'Board' };
    await show({}, [PAGE, filed]);
    expect(host.textContent).toContain('📁 Board');
    expect(host.textContent).toContain('For Dana');
    const search = host.querySelector<HTMLInputElement>('input[type=search]')!;
    type(search, 'dana');
    expect(host.textContent).toContain('Board pack');
    expect(host.textContent).not.toContain('Lunch menu');
    type(search, 'HAUPTSTRASSE'); // full case folding, as the server's
    expect(host.textContent).toContain('Board pack');
    type(search, 'HAUPTSTRAẞE'); // the capital sharp s folds to ss too
    expect(host.textContent).toContain('Board pack');
    expect(host.textContent).not.toContain('Lunch menu');
    expect(host.textContent).not.toContain('Lunch menu');
    type(search, '');
    const select = host.querySelector<HTMLSelectElement>('select[aria-label=Folder]')!;
    await act(async () => {
      select.value = '';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(host.textContent).toContain('Lunch menu');
    expect(host.textContent).not.toContain('Board pack');
    api.updateSite.mockResolvedValue({ ...PAGE, folder: 'Office' });
    await act(async () => {
      button('Note & folder').click();
    });
    const folderField = host.querySelector<HTMLInputElement>('li input[list=site-folders]')!;
    await act(async () => type(folderField, 'Office '));
    expect(api.updateSite).not.toHaveBeenCalled();
    await act(async () => {
      folderField.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    // Only what changed, as the server keeps it; the row stays though it left "in none".
    expect(api.updateSite).toHaveBeenCalledWith(PAGE.id, { folder: 'Office' });
    expect(host.textContent).toContain('Lunch menu');
    expect(host.textContent).toContain('📁 Office');
    expect(api.listSites).toHaveBeenCalledTimes(1);
    api.listSites.mockResolvedValue({ sites: [{ ...PAGE, folder: 'Office' }, filed], caps: { pages: 5, links: 0 } });
    await act(async () => {
      button('Close').click();
    });
    expect(api.listSites).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain('Lunch menu');
  });

  it("saves a row's note after a pause, and keeps the row under a search it no longer matches", async () => {
    const filed = { ...PAGE, id: 9, title: 'Board pack', note: 'For Dana', folder: 'Board' };
    await show({}, [PAGE, filed]);
    type(host.querySelector<HTMLInputElement>('input[type=search]')!, 'dana');
    expect(host.textContent).not.toContain('Lunch menu');
    api.updateSite.mockResolvedValue({ ...filed, note: 'For the board' });
    await act(async () => {
      button('Note & folder').click();
    });
    const note = host.querySelector<HTMLInputElement>('li input[placeholder="Who it is for"]')!;
    await act(async () => type(note, 'For the board'));
    expect(api.updateSite).not.toHaveBeenCalled();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1700));
    });
    expect(api.updateSite).toHaveBeenCalledWith(filed.id, { note: 'For the board' });
    expect(host.textContent).toContain('Board pack');
    expect(host.textContent).toContain('All changes saved');
  });

  it("takes only the note and folder from a filing save's answer", async () => {
    await show();
    // The answer carries an older title and status: only what filing saved is taken.
    api.updateSite.mockResolvedValue({ ...PAGE, title: 'Old menu', status: 'unpublished', note: 'For Dana' });
    await act(async () => {
      button('Note & folder').click();
    });
    const note = host.querySelector<HTMLInputElement>('li input[placeholder="Who it is for"]')!;
    await act(async () => type(note, 'For Dana'));
    await act(async () => {
      note.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(api.updateSite).toHaveBeenCalledWith(PAGE.id, { note: 'For Dana' });
    expect(host.textContent).toContain('All changes saved');
    expect(host.textContent).toContain('Lunch menu');
    expect(host.textContent).not.toContain('Old menu');
    expect(button('Take down')).toBeTruthy();
  });

  it('leaves no unsaved note behind once its page is deleted', async () => {
    resetDrafts();
    await show();
    api.updateSite.mockRejectedValue(new Error('offline'));
    await act(async () => {
      button('Note & folder').click();
    });
    const note = host.querySelector<HTMLInputElement>('li input[placeholder="Who it is for"]')!;
    await act(async () => type(note, 'For Dana'));
    await act(async () => {
      note.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(host.textContent).toContain('Try again');
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    api.deleteSite.mockResolvedValue(undefined);
    api.listSites.mockResolvedValue({ sites: [], caps: { pages: 5, links: 0 } });
    await act(async () => {
      button('Delete').click();
    });
    expect(api.deleteSite).toHaveBeenCalledWith(PAGE.id);
    expect(host.textContent).not.toContain('Lunch menu');
    expect(await flushDrafts()).toBe(true);
  });

  it('leaves nothing behind when a note save still out fails after its page is deleted', async () => {
    resetDrafts();
    await show();
    let fail: (e: Error) => void = () => {};
    api.updateSite.mockReturnValue(new Promise((_, no) => (fail = no)));
    await act(async () => {
      button('Note & folder').click();
    });
    const note = host.querySelector<HTMLInputElement>('li input[placeholder="Who it is for"]')!;
    await act(async () => type(note, 'For Dana'));
    await act(async () => {
      note.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(api.updateSite).toHaveBeenCalledWith(PAGE.id, { note: 'For Dana' });
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    api.deleteSite.mockResolvedValue(undefined);
    api.listSites.mockResolvedValue({ sites: [], caps: { pages: 5, links: 0 } });
    await act(async () => {
      button('Delete').click();
    });
    await act(async () => fail(new Error('not found')));
    expect(await flushDrafts()).toBe(true);
  });

  it('duplicates a page only once its note is saved, and not when that save fails', async () => {
    resetDrafts();
    await show();
    let land = () => {};
    api.updateSite.mockReturnValueOnce(new Promise((ok) => (land = () => ok({ ...PAGE, note: 'For Dana' }))));
    api.copySite.mockResolvedValue({ ...PAGE, id: 4, address: 'https://sites.example/menu-P2xR8sLm4Q' });
    await act(async () => {
      button('Note & folder').click();
    });
    const note = host.querySelector<HTMLInputElement>('li input[placeholder="Who it is for"]')!;
    await act(async () => type(note, 'For Dana'));
    await act(async () => {
      button('Duplicate').click();
    });
    expect(api.updateSite).toHaveBeenCalledWith(PAGE.id, { note: 'For Dana' });
    expect(api.copySite).not.toHaveBeenCalled();
    await act(async () => land());
    expect(api.copySite).toHaveBeenCalledWith(PAGE.id);
    // A note that will not save stops the copy.
    api.updateSite.mockRejectedValue(new Error('offline'));
    await act(async () => type(note, 'For Sam'));
    await act(async () => {
      button('Duplicate').click();
    });
    expect(api.copySite).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('the note isn’t saved yet');
    resetDrafts(); // the failed note stays in the shared store otherwise
  });

  it('publishes a pasted page and shows its address', async () => {
    await show({}, []);
    api.createPage.mockResolvedValue(PAGE);
    type(host.querySelector('textarea')!, '# Lunch menu');
    type(host.querySelector<HTMLInputElement>('input[placeholder="menu"]')!, 'Menu');
    await act(async () => {
      button('Publish').click();
    });
    expect(api.createPage).toHaveBeenCalledWith({ content: '# Lunch menu', format: 'markdown', name: 'menu' });
    expect(host.querySelector('[role=status]')?.textContent).toContain(PAGE.address);
    expect(api.listSites).toHaveBeenCalledTimes(2);
  });

  it('ignores an older list load that fails after a newer one answered', async () => {
    resetSession();
    todoApi.getSession.mockResolvedValue(SESSION);
    await act(async () => {
      await bootstrap();
    });
    let failFirst: (e: Error) => void = () => {};
    api.listSites
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          failFirst = reject;
        }),
      )
      .mockResolvedValue({ sites: [PAGE], caps: { pages: 5, links: 0 } });
    await act(async () => {
      root.render(
        <MemoryRouter>
          <SitesPage />
        </MemoryRouter>,
      );
    });
    api.createPage.mockResolvedValue(PAGE);
    type(host.querySelector('textarea')!, '# Lunch menu');
    await act(async () => {
      button('Publish').click();
    });
    expect(host.textContent).toContain('Lunch menu');
    await act(async () => {
      failFirst(new Error('network'));
    });
    expect(host.querySelector('[role=alert]')).toBeNull();
  });

  it('drops the "published" note once that page is taken down', async () => {
    await show();
    api.createPage.mockResolvedValue(PAGE);
    type(host.querySelector('textarea')!, '# Lunch menu');
    await act(async () => {
      button('Publish').click();
    });
    expect(host.querySelector('[role=status]')).not.toBeNull();
    api.updateSite.mockResolvedValue({ ...PAGE, status: 'unpublished' });
    await act(async () => {
      button('Take down').click();
    });
    expect(host.querySelector('[role=status]')).toBeNull();
  });

  it('refuses a file over 2 MB without reading it', async () => {
    await show({}, []);
    const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
    const big = new File(['x'], 'huge.md');
    Object.defineProperty(big, 'size', { value: 2_000_001 });
    const text = vi.spyOn(big, 'text');
    Object.defineProperty(input, 'files', { value: [big] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(text).not.toHaveBeenCalled();
    expect(host.querySelector('[role=alert]')?.textContent).toBe('A page is at most 2 MB.');
  });

  it('takes a page from a file, as HTML when the file is', async () => {
    await show({}, []);
    const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
    const file = new File(['<p>Hi</p>'], 'menu.html', { type: 'text/html' });
    Object.defineProperty(input, 'files', { value: [file] });
    // Cleared once taken, so picking the same file again fires a change.
    const valueSet = vi.fn();
    Object.defineProperty(input, 'value', { set: valueSet, get: () => '' });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.querySelector('textarea')!.value).toBe('<p>Hi</p>');
    expect(host.querySelector<HTMLSelectElement>('form select')!.value).toBe('html');
    expect(valueSet).toHaveBeenCalledWith('');
  });

  it('holds the form while a file is read, so the old text cannot be published', async () => {
    await show({}, []);
    type(host.querySelector('textarea')!, '# Old');
    const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
    let finish: (text: string) => void = () => {};
    const slow = new File(['<p>New</p>'], 'new.html');
    vi.spyOn(slow, 'text').mockReturnValue(
      new Promise((r) => {
        finish = r;
      }),
    );
    Object.defineProperty(input, 'files', { value: [slow] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(button('Publish').matches(':disabled')).toBe(true);
    expect(host.querySelector('textarea')!.matches(':disabled')).toBe(true);
    await act(async () => {
      finish('<p>New</p>');
    });
    expect(button('Publish').matches(':disabled')).toBe(false);
    expect(host.querySelector('textarea')!.value).toBe('<p>New</p>');
  });

  it("replaces a page's content at the same address, but never a synced folder's", async () => {
    await show({}, [PAGE, { ...PAGE, id: 4, title: 'Deck', layout: 'files', file_count: 3 }]);
    // One Replace button: the files page has none.
    expect([...host.querySelectorAll('button')].filter((b) => b.textContent === 'Replace content')).toHaveLength(1);
    await act(async () => {
      button('Replace content').click();
    });
    const panel = host.querySelector('li textarea') as HTMLTextAreaElement;
    expect(panel.closest('li')!.textContent).toContain('Lunch menu');
    expect(button('Replace').matches(':disabled')).toBe(true);
    type(panel, '# Tuesday menu');
    api.updateSite.mockResolvedValue({ ...PAGE });
    await act(async () => {
      button('Replace').click();
    });
    expect(api.updateSite).toHaveBeenCalledWith(3, { content: '# Tuesday menu', format: 'markdown' });
    expect(host.querySelector('li textarea')).toBeNull();
    expect(api.listSites).toHaveBeenCalledTimes(2);
  });

  it('takes a page down, and deletes only after a yes', async () => {
    await show();
    api.updateSite.mockResolvedValue({ ...PAGE, status: 'unpublished' });
    await act(async () => {
      button('Take down').click();
    });
    expect(api.updateSite).toHaveBeenCalledWith(3, { status: 'unpublished' });
    vi.stubGlobal(
      'confirm',
      vi.fn(() => false),
    );
    await act(async () => {
      button('Delete').click();
    });
    expect(api.deleteSite).not.toHaveBeenCalled();
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    api.deleteSite.mockResolvedValue(undefined);
    await act(async () => {
      button('Delete').click();
    });
    expect(api.deleteSite).toHaveBeenCalledWith(3);
  });

  it('holds short links back while the cap is 0 (a hosted account, email unconfirmed)', async () => {
    await show();
    expect(host.textContent).toContain('Add one in Settings');
    expect(host.querySelector('input[type=url]')!.matches(':disabled')).toBe(true);
    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);
    // A server that sends no mail has no email form to point at.
    await show({ mail: false });
    expect(host.textContent).toContain('this server sends no mail');
    expect(host.textContent).not.toContain('Add one in Settings');
    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);
    // A one-list self-host gets short links with no email at all.
    await show({ hosted: false }, [PAGE], { pages: 1000, links: 1000 });
    expect(host.textContent).not.toContain('Short links need a confirmed email');
    api.createLink.mockResolvedValue({ ...PAGE, id: 4, kind: 'link', target: 'https://example.com' });
    type(host.querySelector<HTMLInputElement>('input[type=url]')!, 'https://example.com');
    await act(async () => {
      button('Make a short link').click();
    });
    expect(api.createLink).toHaveBeenCalledWith({ url: 'https://example.com', name: undefined });
  });
});
