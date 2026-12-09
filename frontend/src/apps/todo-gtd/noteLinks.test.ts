import { describe, expect, it } from 'vitest';
import { noteLinks } from './noteLinks';

describe('noteLinks', () => {
  it('finds each web address, in order, once', () => {
    expect(
      noteLinks(
        'Daily Cards: https://daily-cards.simplesites.page/\n\nThen http://example.com/a?b=1#c and https://daily-cards.simplesites.page/ again',
      ),
    ).toEqual(['https://daily-cards.simplesites.page/', 'http://example.com/a?b=1#c']);
  });

  it('finds an address typed with www. but no scheme, and opens it over https', () => {
    expect(noteLinks('Look at www.google.com, then WWW.Example.org/a?b=1.')).toEqual([
      'https://www.google.com',
      'https://WWW.Example.org/a?b=1',
    ]);
  });

  it('skips a www. that is not an address yet', () => {
    expect(noteLinks('www. and www.google and awww.cute.com')).toEqual([]);
  });

  it('finds none in notes without an address', () => {
    expect(noteLinks('')).toEqual([]);
    expect(noteLinks('Call Sam at 555-0100, see example.com')).toEqual([]);
  });

  it('leaves closing punctuation out of the address', () => {
    expect(noteLinks('See https://a.com/x. Or https://b.com/y, or "https://c.com/z"!')).toEqual([
      'https://a.com/x',
      'https://b.com/y',
      'https://c.com/z',
    ]);
  });

  it('leaves curly quotes and an ellipsis out of the address', () => {
    expect(noteLinks('“https://a.com/x” and ‘https://b.com/y’ or «https://c.com/z» https://d.com/w…')).toEqual([
      'https://a.com/x',
      'https://b.com/y',
      'https://c.com/z',
      'https://d.com/w',
    ]);
  });

  it('keeps a bracket the address opened and drops one it did not', () => {
    expect(noteLinks('(https://a.com/x) and https://en.wikipedia.org/wiki/Foo_(bar)')).toEqual([
      'https://a.com/x',
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    ]);
  });

  it('never makes a link of another scheme', () => {
    expect(noteLinks('javascript:alert(1) data:text/html,hi ftp://a.com file:///etc/passwd')).toEqual([]);
  });

  it('skips a bare scheme with no host', () => {
    expect(noteLinks('https:// and http://')).toEqual([]);
  });
});
