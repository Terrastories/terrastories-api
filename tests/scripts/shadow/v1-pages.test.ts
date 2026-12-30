/** V1 page reader (#433): synthetic pages after the real V1 templates. */
import { describe, expect, it } from 'vitest';
import {
  fileOf,
  homePage,
  LayoutError,
  listPage,
  localPath,
  loginForm,
  placePage,
  SignedOutError,
  speakerPage,
  storyPage,
} from '../../../scripts/shadow/v1-pages.js';
import * as html from './v1-templates.js';

const blob = (id: string, name = 'file.png') => ({
  blob: id,
  path: `/rails/active_storage/blobs/redirect/${id}/${name}`,
});

describe('V1 list pages', () => {
  it('reads the ids, the filters and the next page', () => {
    const page = html.list('stories', ['stories/3', 'stories/1'], {
      next: 2,
      limit: 2,
      places: [10, 11],
      speakers: [20],
    });
    expect(listPage(page, 'stories')).toEqual({
      community: 'ZZSECRET & community',
      refs: [
        { kind: 'stories', id: 3 },
        { kind: 'stories', id: 1 },
      ],
      next: 2,
      options: { places: [10, 11], speakers: [20] },
    });
  });

  it('reads search results of every kind', () => {
    const page = html.list('search', ['stories/1', 'places/2', 'speakers/3']);
    expect(listPage(page, 'search').refs).toEqual([
      { kind: 'stories', id: 1 },
      { kind: 'places', id: 2 },
      { kind: 'speakers', id: 3 },
    ]);
  });

  it('accepts an empty list only with its message', () => {
    const empty = html.list('places', []);
    expect(listPage(empty, 'places').refs).toEqual([]);
    expect(() =>
      listPage(empty.replace('<p>No results</p>', ''), 'places')
    ).toThrow(LayoutError);
  });

  it('accepts /member as the address of the story list', () => {
    const page = html
      .list('stories', ['stories/1'])
      .replace('href="/en/member/stories">en', 'href="/en/member">en')
      .replace('href="/pt/member/stories">pt', 'href="/pt/member">pt');
    expect(listPage(page, 'stories').refs).toHaveLength(1);
  });

  const good = html.list('places', ['places/1', 'places/2'], {
    next: 2,
    limit: 2,
  });
  it.each([
    ['another page', html.list('speakers', ['speakers/1'])],
    ['an error page', '<!DOCTYPE html><html><body>Error</body></html>'],
    ['no page', ''],
    ['a page cut short', good.slice(0, good.indexOf('</main>') - 200)],
    ['no list', good.replace('infinite-scroll"', 'other"')],
    ['a list with no entries', good.replace(/<a class="card"[\s\S]*<\/a>/, '')],
    ['an entry of another kind', good.replace('/places/2', '/stories/2')],
    ['an entry without an id', good.replace('/places/2', '/places/new')],
    ['an unreadable next link', good.replace('offset=2', 'cursor=x')],
    ['an unknown pagination link', good.replace('rel="next"', '')],
  ])('refuses %s', (_name, page) => {
    expect(() => listPage(page, 'places')).toThrow(LayoutError);
  });

  it('refuses a search result without an address', () => {
    const page = html
      .list('search', ['stories/1'])
      .replace('<div class="row">', '<div class="row"></div><div class="row">');
    expect(() => listPage(page, 'search')).toThrow(LayoutError);
  });

  it('tells the login page apart', () => {
    expect(() => listPage(html.login(), 'places')).toThrow(SignedOutError);
    expect(() => homePage(html.login())).toThrow(SignedOutError);
    expect(loginForm(html.login('a&amp;b'))).toEqual({
      action: '/en/login',
      token: 'a&b',
    });
    expect(() => loginForm('<html></html>')).toThrow(LayoutError);
    expect(() =>
      loginForm(html.login().replace('/en/login', '/en/search'))
    ).toThrow(LayoutError);
  });
});

describe('V1 record pages', () => {
  it('reads a story: map places, people and original files', () => {
    const page = html.story(1, {
      places: [10, 11],
      interviewer: { id: 21, name: "D'E" },
      people: [
        { id: 20, name: 'A "B" <C>', photo: 'p' },
        { id: 21, name: "D'E" },
      ],
      media: [html.picture('a'), html.video('b'), 'notes.pdf'],
    });
    expect(storyPage(page, 1)).toEqual({
      places: [10, 11],
      interviewer: "D'E",
      speakers: ['A "B" <C>', "D'E"],
      media: [blob('a'), blob('b', 'v.mp4'), null],
    });
    expect(storyPage(html.story(1, {}), 1).interviewer).toBeNull();
    expect(() => storyPage(page.replace('>Speaker<', '>Other<'), 1)).toThrow(
      LayoutError
    );
  });

  it('reads a place, without the photo of the signed-in account', () => {
    const at = { id: 10, name: 'ZZSECRET' };
    expect(
      placePage(html.place({ ...at, photo: 'p' }, [1, 2], 'n'), 10)
    ).toEqual({ photo: blob('p'), audio: blob('n', 'n.mp3'), stories: [1, 2] });
    expect(placePage(html.place(at, []), 10)).toEqual({
      photo: null,
      audio: null,
      stories: [],
    });
  });

  it('reads a speaker', () => {
    const read = (details: string[]) =>
      speakerPage(
        html.speaker(
          { id: 20, name: 'ZZSECRET', photo: 'p' },
          [1],
          details.map(html.escape)
        ),
        20
      );
    expect(read(['January 01, 1950', 'A & B'])).toEqual({
      photo: blob('p'),
      stories: [1],
      birthDate: '1950-01-01',
      birthplace: 'A & B',
    });
    expect(read(['December 31, 0950'])).toMatchObject({
      birthDate: '0950-12-31',
      birthplace: null,
    });
    expect(read(['A & B'])).toMatchObject({
      birthDate: null,
      birthplace: 'A & B',
    });
    expect(read([])).toMatchObject({ birthDate: null, birthplace: null });
    expect(() => read(['A & B', 'January 01, 1950'])).toThrow(LayoutError);
    expect(() => read(['January 01, 1950', 'A', 'B'])).toThrow(LayoutError);
  });

  it('refuses the page of another record or kind, and unknown files', () => {
    const place = html.place({ id: 10, name: 'x' }, [1]);
    const story = html.story(1, { media: [html.picture('a')] });
    expect(() => placePage(place, 11)).toThrow(LayoutError);
    expect(() => storyPage(story, 2)).toThrow(LayoutError);
    expect(() =>
      storyPage(
        story.replace('static-map"></div>', '').replace('staticMap(', '('),
        1
      )
    ).toThrow(LayoutError);
    expect(() =>
      storyPage(
        story.replace(
          /src="[^"]*variation[^"]*file.png" \/><\/p>/,
          'src="/x.png" /></p>'
        ),
        1
      )
    ).toThrow(LayoutError);
    expect(() =>
      placePage(place.replace('home-icon-ab12.svg', 'other.svg'), 10)
    ).toThrow(LayoutError);
  });
});

describe('V1 map screen', () => {
  it('reads the role and each story with its relations', () => {
    const page = html.home('editor', [
      { id: 1, places: [10, 10], speakers: [20], links: [5] },
    ]);
    expect(homePage(page)).toEqual({
      role: 'editor',
      stories: [{ id: 1, places: [10, 10], speakers: [20], links: [5] }],
    });
  });

  it('refuses a page without its data', () => {
    const page = html.home('editor', []);
    expect(() => homePage('<html></html>')).toThrow(LayoutError);
    expect(() => homePage(page.replace('&quot;stories', 'stories'))).toThrow(
      LayoutError
    );
    expect(() => homePage(page.replace('stories', 'other'))).toThrow(
      LayoutError
    );
  });
});

it('reads addresses with and without a language', () => {
  expect(localPath('/en')).toBe('/');
  expect(localPath('http://v1.test/mat/member/stories/1?x=1')).toBe(
    '/member/stories/1'
  );
  expect(localPath('/member/')).toBe('/member');
  expect(fileOf('/assets/speaker.png')).toBeUndefined();
  expect(fileOf('/rails/active_storage/blobs/a/b.png')).toEqual(
    blob('a', 'b.png')
  );
});
