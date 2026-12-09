/** The web addresses written in a todo's notes, in order, each once.
 *
 *  Notes stay plain text in a textarea (typing in them must not fight with links), so the
 *  addresses are pulled out and shown under the box as links. Only http and https count:
 *  a `javascript:` or `data:` address in notes an AI wrote must never become a link. A
 *  sentence's closing punctuation is not part of the address ("see https://a.com/x."), and
 *  neither are quotes, straight or curly (notes pasted from a phone or written by an AI).
 */
const ADDRESS = /\bhttps?:\/\/[^\s<>"'`“”‘’«»]+/gi;
const TRAILING = /[.,;:!?*_~…]+$/;

export function noteLinks(notes: string): string[] {
  const found: string[] = [];
  for (const match of notes.matchAll(ADDRESS)) {
    const url = trimEnd(match[0]);
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    } catch {
      continue;
    }
    if (!found.includes(url)) found.push(url);
  }
  return found;
}

/** Drop closing punctuation, and a closing bracket the address did not open
 *  ("(https://a.com)" ends at .com, "https://en.wikipedia.org/wiki/Foo_(bar)" keeps its bracket). */
function trimEnd(url: string): string {
  let out = url;
  for (;;) {
    const before = out;
    out = out.replace(TRAILING, '');
    for (const [open, close] of [
      ['(', ')'],
      ['[', ']'],
      ['{', '}'],
    ]) {
      if (out.endsWith(close) && count(out, close) > count(out, open)) out = out.slice(0, -1);
    }
    if (out === before) return out;
  }
}

const count = (s: string, ch: string) => s.split(ch).length - 1;
