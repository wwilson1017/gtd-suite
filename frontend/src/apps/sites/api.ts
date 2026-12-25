// Simple Sites — the pages-and-links API (backend/site_routes.py), through the todo
// app's fetch, which names the session's list (X-List) and handles signed-out,
// put-away and list-changed answers the same way for every app.
import { todoFetch } from '../todo-gtd/api';
import type { Site, SiteCaps, SiteFolder, SiteRecords, SiteVersion, SiteViews } from './types';

function send<T>(method: string, sub: string, body?: unknown): Promise<T> {
  return todoFetch<T>(sub, { method, body: body === undefined ? undefined : JSON.stringify(body) });
}

export function listSites(): Promise<{ sites: Site[]; caps: SiteCaps; folders?: SiteFolder[] }> {
  return todoFetch<{ sites: Site[]; caps: SiteCaps; folders?: SiteFolder[] }>('/sites');
}

type Filing = { note?: string; folder?: string };

export function createPage(
  page: { content: string; format: 'markdown' | 'html'; name?: string } & Filing,
): Promise<Site> {
  return send('POST', '/sites', page);
}

export function createLink(link: { url: string; name?: string; short_name?: string } & Filing): Promise<Site> {
  return send('POST', '/sites/links', link);
}

export function copySite(id: number): Promise<Site> {
  return send('POST', `/sites/${id}/copy`);
}

export function updateSite(
  id: number,
  fields: {
    expires?: string;
    status?: Site['status'];
    /** New content: the address and everything else about the page stay. */
    content?: string;
    format?: 'markdown' | 'html';
    title?: string;
    password?: string;
    data?: Site['data'];
    /** A Super Short URL: a name, '*' for a made-up one, '' frees it. */
    short_name?: string;
  } & Filing,
): Promise<Site> {
  return send('PUT', `/sites/${id}`, fields);
}

/** Whether this page or link could claim a Super Short name now (why not, if not); no name: a free made-up one. */
export function checkShortName(id: number, name?: string): Promise<{ name: string; free: boolean; why?: string }> {
  return todoFetch(`/sites/${id}/short-name${name === undefined ? '' : `?name=${encodeURIComponent(name)}`}`);
}

/** Only the person in the Sites app can delete a page or link. */
export function deleteSite(id: number): Promise<void> {
  return send('DELETE', `/sites/${id}`).then(() => undefined);
}

export function readSiteData(id: number, before?: number): Promise<SiteRecords> {
  return todoFetch(`/sites/${id}/data?limit=200${before === undefined ? '' : `&before=${before}`}`);
}

export function clearSiteData(id: number): Promise<void> {
  return send('DELETE', `/sites/${id}/data`).then(() => undefined);
}

/** Replace one owner record's whole object (the editor holds all of it). */
export function updateSiteRecord(
  id: number,
  recordId: number,
  data: Record<string, unknown>,
): Promise<{ id: number; at: string; updated: string }> {
  return send('PUT', `/sites/${id}/data/${recordId}`, { data, replace: true });
}

export function removeSiteRecord(id: number, recordId: number): Promise<void> {
  return send('DELETE', `/sites/${id}/data/${recordId}`).then(() => undefined);
}

// A one-use link the browser downloads itself, streaming to disk: a Blob would hold a
// whole site (up to 1 GB) in the tab's memory first.
export async function downloadZip(id: number): Promise<void> {
  const { url } = await send<{ url: string }>('POST', `/sites/${id}/zip-link`);
  const a = Object.assign(document.createElement('a'), { href: url, download: `site-${id}.zip` });
  a.click();
}

export function readSiteViews(id: number, days: number): Promise<SiteViews> {
  return todoFetch(`/sites/${id}/views?days=${days}`);
}

export function listSiteVersions(id: number): Promise<{ versions: SiteVersion[] }> {
  return todoFetch(`/sites/${id}/versions`);
}

export function getSiteVersion(id: number, version: number): Promise<SiteVersion> {
  return todoFetch(`/sites/${id}/versions/${version}`);
}

export function restoreSiteVersion(id: number, version: number): Promise<Site> {
  return send('POST', `/sites/${id}/versions/${version}/restore`);
}
