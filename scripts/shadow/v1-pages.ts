/**
 * Reads record ids out of the signed-in HTML pages of V1 (Rails). Pure: text
 * in, ids out. Written against the templates of the V1 commit pinned in
 * sandbox/compose.yml (rails/app/views/dashboard, views/home).
 *
 * V1 escapes every value it prints and strips all tags but strong, em and u
 * from descriptions, so an <a>, <div> or <p class> comes from a template. A
 * page that does not have the markers its template prints throws a LayoutError:
 * a page this module does not understand is never an empty list.
 *
 * People's names leave this module only for comparison in memory.
 */

/** Messages are fixed text: they never hold page content. */
export class LayoutError extends Error {}
/** The login form came instead of the page. */
export class SignedOutError extends Error {}

export type Kind = 'stories' | 'places' | 'speakers';
export const KINDS = ['stories', 'places', 'speakers'] as const;

export interface Ref {
  kind: Kind;
  id: number;
}

/** A file V1 shows, as its original and not as the thumbnail in the page. */
export interface V1File {
  /** The blob's signed id. It must not be printed. */
  blob: string;
  /** Path of the original file on V1. */
  path: string;
}

interface Tag {
  name: string;
  close: boolean;
  attrs: Record<string, string>;
  start: number;
  end: number;
}

export function demand(condition: unknown, message: string): asserts condition {
  if (!condition) throw new LayoutError(message);
}

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export const decode = (text: string) =>
  text.replace(
    /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi,
    (whole, decimal?: string, hex?: string, name?: string) => {
      if (name) return NAMED[name.toLowerCase()]!;
      const code = decimal ? Number(decimal) : parseInt(hex!, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
  );

/** Tags in order. The content of comments, scripts and styles is skipped. */
export function tagsOf(html: string): Tag[] {
  const found: Tag[] = [];
  const pattern =
    /<!--[\s\S]*?-->|<(\/?)([a-z][a-z0-9-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  for (let m = pattern.exec(html); m; m = pattern.exec(html)) {
    if (m[2] === undefined) continue;
    const name = m[2].toLowerCase();
    const attrs: Record<string, string> = {};
    for (const a of m[3]!.matchAll(
      /([a-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gi
    ))
      attrs[a[1]!.toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? '');
    const close = m[1] === '/';
    found.push({ name, close, attrs, start: m.index, end: pattern.lastIndex });
    if (!close && (name === 'script' || name === 'style')) {
      const end = html.toLowerCase().indexOf('</' + name, pattern.lastIndex);
      demand(end >= 0, 'a script or style is not closed');
      pattern.lastIndex = end;
    }
  }
  return found;
}

const hasClass = (tag: Tag, name: string) =>
  (tag.attrs.class ?? '').split(/\s+/).includes(name);

const opens = (tag: Tag, name: string, className?: string) =>
  !tag.close &&
  tag.name === name &&
  (className === undefined || hasClass(tag, className));

/** Path of a link without V1's optional language prefix: /en/member/… */
export function localPath(href: string): string | undefined {
  let url: URL;
  try {
    url = new URL(href, 'http://v1.invalid');
  } catch {
    return undefined;
  }
  const path = url.pathname.replace(
    /^\/[a-z]{2,3}(?:-[A-Za-z]{2,4})?(?=\/|$)/,
    ''
  );
  return path.replace(/\/$/, '') || '/';
}

/** The text directly after a tag. */
const textAfter = (html: string, tags: Tag[], tag: Tag) =>
  decode(html.slice(tag.end, tags[tags.indexOf(tag) + 1]?.start)).trim();

const refOf = (tag: Tag): Ref | undefined => {
  const match = /^\/member\/(stories|places|speakers)\/(\d{1,15})$/.exec(
    localPath(tag.attrs.href ?? '') ?? ''
  );
  return match ? { kind: match[1] as Kind, id: Number(match[2]) } : undefined;
};

export const isLoginPage = (html: string) =>
  tagsOf(html).some(
    (tag) => opens(tag, 'input') && tag.attrs.name === 'user[password]'
  );

/**
 * The login form's address and the token it sends back. The token is valid only
 * for that address, which holds the language even when the page's own does not.
 */
export function loginForm(html: string): { action: string; token: string } {
  demand(isLoginPage(html), 'the login page has no password field');
  const tags = tagsOf(html);
  const token = tags.find(
    (tag) => opens(tag, 'input') && tag.attrs.name === 'authenticity_token'
  )?.attrs.value;
  demand(token, 'the login page has no form token');
  const action = tags.find(
    (tag) =>
      opens(tag, 'form') &&
      tag.attrs.method === 'post' &&
      localPath(tag.attrs.action ?? '') === '/login'
  )?.attrs.action;
  demand(action, 'the login page has no form address');
  return { action: new URL(action, 'http://v1.invalid').pathname, token };
}

interface Dashboard {
  /** Everything after <main>: the menu and the user's own photo are before. */
  tags: Tag[];
  /** Name of the signed-in account's community, for comparison only. */
  community: string;
}

/** Checks that this is a whole signed-in dashboard page for this path. */
function dashboard(html: string, path: string): Dashboard {
  if (isLoginPage(html)) throw new SignedOutError('V1 shows the login page');
  const tags = tagsOf(html);
  const main = tags.findIndex((tag) => opens(tag, 'main'));
  demand(
    main > 0 &&
      tags.some((tag) => opens(tag, 'body', 'content-wrapper')) &&
      tags.some((tag) => opens(tag, 'form', 'search')) &&
      /<\/html>\s*$/.test(html),
    'not a dashboard page'
  );
  const menu = tags.slice(0, main);
  // The language links repeat the address of the page itself. Rails may write
  // the story list as /member, which shows the same page.
  const own = path === '/member/stories' ? [path, '/member'] : [path];
  demand(
    menu.some(
      (tag) =>
        opens(tag, 'a', 'badge') &&
        own.includes(localPath(tag.attrs.href ?? '') ?? '')
    ),
    'the page is not the one requested'
  );
  const title = menu.findIndex((tag) => opens(tag, 'h1'));
  const end = menu[title + 1];
  demand(title >= 0 && end?.name === 'h1' && end.close, 'no community name');
  return {
    tags: tags.slice(main + 1),
    community: decode(html.slice(menu[title]!.end, end.start)),
  };
}

export interface ListPage {
  refs: Ref[];
  /** The offset of the next page, when V1 links one. */
  next?: number;
  community: string;
  /** Ids offered by the story list's place and speaker filters. */
  options?: { places: number[]; speakers: number[] };
}

const optionsOf = (tags: Tag[], name: string): number[] => {
  const start = tags.findIndex(
    (tag) => opens(tag, 'select') && tag.attrs.name === name
  );
  demand(start >= 0, 'the story list has no filter');
  const found: number[] = [];
  for (const tag of tags.slice(start + 1)) {
    if (tag.name === 'select') return found;
    if (!opens(tag, 'option') || !tag.attrs.value) continue;
    demand(/^\d{1,15}$/.test(tag.attrs.value), 'a filter option has no id');
    found.push(Number(tag.attrs.value));
  }
  throw new LayoutError('a filter is not closed');
};

/** A list page (stories, places, speakers) or the search results. */
export function listPage(html: string, page: Kind | 'search'): ListPage {
  const path = '/member/' + page;
  const { tags, community } = dashboard(html, path);
  const index = (test: (tag: Tag) => boolean) => {
    const all = tags.flatMap((tag, i) => (test(tag) ? [i] : []));
    demand(all.length <= 1, 'a list marker is repeated');
    return all[0] ?? -1;
  };
  const scroll = index((tag) => opens(tag, 'div', 'infinite-scroll'));
  const part = (name: string) =>
    index(
      (tag) => opens(tag, 'div') && tag.attrs['data-infinite-scroll'] === name
    );
  const entries = part('entries');
  const pagination = part('pagination');
  demand(scroll >= 0, 'no list in a list page');
  const options =
    page === 'stories'
      ? {
          places: optionsOf(tags, 'place'),
          speakers: optionsOf(tags, 'speaker'),
        }
      : undefined;
  const base = { community, ...(options ? { options } : {}) };

  if (entries < 0) {
    const rest = tags.slice(scroll + 1);
    demand(
      pagination < 0 &&
        rest[0] !== undefined &&
        opens(rest[0], 'p') &&
        !rest.some((tag) => opens(tag, 'a')),
      'an empty list without its message'
    );
    return { ...base, refs: [] };
  }
  demand(scroll < entries && entries < pagination, 'list parts out of order');
  const rows = tags.slice(entries + 1, pagination);
  const refs = rows
    .filter((tag) => opens(tag, 'a'))
    .map((tag) => {
      const ref = refOf(tag);
      demand(
        ref &&
          (page === 'search' || (ref.kind === page && hasClass(tag, 'card'))),
        'an entry without a record address'
      );
      return ref;
    });
  demand(refs.length > 0, 'a list without entries');
  if (page === 'search')
    demand(
      rows.filter((tag) => opens(tag, 'div', 'row')).length === refs.length,
      'a search result without a record address'
    );

  let next: number | undefined;
  for (const tag of tags.slice(pagination + 1)) {
    if (!opens(tag, 'a')) continue;
    const rel = tag.attrs.rel;
    demand(rel === 'next' || rel === 'prev', 'an unknown link after the list');
    if (rel === 'prev') continue;
    const href = tag.attrs.href ?? '';
    const offset =
      localPath(href) === path && /[?&]offset=(\d{1,9})(?:&|$)/.exec(href);
    demand(offset && next === undefined, 'an unreadable next link');
    next = Number(offset[1]);
  }
  return { ...base, refs, ...(next !== undefined ? { next } : {}) };
}

/** The file behind an ActiveStorage address, or undefined for any other. */
export function fileOf(address: string): V1File | undefined {
  let path: string;
  try {
    path = new URL(address, 'http://v1.invalid').pathname;
  } catch {
    return undefined;
  }
  const match =
    /^\/rails\/active_storage\/(?:blobs|representations)\/(?:(?:redirect|proxy)\/)?([^/]+)\/(?:.*\/)?([^/]+)$/.exec(
      path
    );
  return match
    ? {
        blob: match[1]!,
        path: `/rails/active_storage/blobs/redirect/${match[1]}/${match[2]}`,
      }
    : undefined;
}

/** The picture of a place or speaker page: a file, or V1's stand-in. */
function avatar(tags: Tag[]): V1File | null {
  const card = tags.findIndex((tag) => opens(tag, 'div', 'avatar-card'));
  const image = tags.slice(card + 1).find((tag) => !tag.close);
  demand(card >= 0 && image?.name === 'img', 'no picture in a record page');
  const file = fileOf(image.attrs.src ?? '');
  demand(
    file || /\/(?:home-icon|speaker)[^/]*$/.test(image.attrs.src ?? ''),
    'an unknown picture address'
  );
  return file ?? null;
}

/** The story cards under a place or speaker. */
function nestedStories(tags: Tag[]): number[] {
  const start = tags.findIndex((tag) => opens(tag, 'div', 'collection'));
  demand(start >= 0, 'no story list in a record page');
  const rest = tags.slice(start + 1);
  const cards = rest.filter((tag) => opens(tag, 'a'));
  if (cards.length === 0)
    demand(rest[0] && opens(rest[0], 'p'), 'an empty list without its message');
  return cards.map((tag) => {
    const ref = refOf(tag);
    demand(
      ref?.kind === 'stories' && hasClass(tag, 'card'),
      'a story card without a record address'
    );
    return ref.id;
  });
}

export const isId = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;

/** The GeoJSON V1 hands to its map at the end of a record page. */
function mapMarkers(html: string): Record<string, unknown> {
  const call = html.lastIndexOf('Terrastories.map_utils.staticMap(');
  demand(call >= 0, 'no map in a record page');
  const script = html.slice(call, html.indexOf('</script', call));
  const json = /^\s*(\{"type":"Feature.*\})\s*$/m.exec(script)?.[1];
  demand(json, 'no map points in a record page');
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    throw new LayoutError('unreadable map points');
  }
}

export interface StoryPage {
  /** Places on the story's map. V1 leaves out those without coordinates. */
  places: number[];
  /** Names, in memory only. */
  speakers: string[];
  interviewer: string | null;
  /** null: V1 shows the file's name and no address. */
  media: Array<V1File | null>;
}

export function storyPage(html: string, id: number): StoryPage {
  const { tags } = dashboard(html, '/member/stories/' + id);
  demand(
    tags.some((tag) => opens(tag, 'div', 'two-columns-left')) &&
      tags.some((tag) => opens(tag, 'p', 'render-lines')) &&
      tags.some((tag) => opens(tag, 'section', 'collection')),
    'not a story page'
  );
  const markers = mapMarkers(html);
  demand(Array.isArray(markers.features), 'no map points in a story page');
  const places = (markers.features as Array<{ id?: unknown } | null>).map(
    (feature) => {
      demand(isId(feature?.id), 'a map point without an id');
      return feature.id;
    }
  );
  const speakers: string[] = [];
  let interviewer: string | null = null;
  for (const [i, tag] of tags.entries()) {
    if (!opens(tag, 'span', 'card--mini')) continue;
    const image = tags[i + 1];
    const name = image && opens(image, 'img') ? image.attrs.title : undefined;
    demand(name !== undefined, 'a person without a name');
    const rest = tags.slice(i + 1);
    const card = rest.slice(
      0,
      rest.findIndex((t) => t.close && t.name === 'span')
    );
    const label = card.find((t) => opens(t, 'div', 'small'));
    // Without a language in the address, V1 answers in English.
    const part = label && textAfter(html, tags, label);
    demand(
      part === 'Speaker' || (part === 'Interviewer' && interviewer === null),
      'a person without a known part'
    );
    if (part === 'Speaker') speakers.push(name);
    else interviewer = name;
  }
  const media = tags.flatMap((tag, i) => {
    if (!opens(tag, 'p', 'media')) return [];
    const rest = tags.slice(i + 1);
    const end = rest.findIndex((t) => t.close && t.name === 'p');
    demand(end >= 0, 'a media block is not closed');
    const shown = rest
      .slice(0, end)
      .find((t) => opens(t, 'source') || opens(t, 'img'));
    if (!shown) return [null];
    const file = fileOf(shown.attrs.src ?? '');
    demand(file, 'an unknown media address');
    return [file];
  });
  return { places, speakers, interviewer, media };
}

export interface PlacePage {
  photo: V1File | null;
  audio: V1File | null;
  stories: number[];
}

export function placePage(html: string, id: number): PlacePage {
  const { tags } = dashboard(html, '/member/places/' + id);
  demand(mapMarkers(html).id === id, 'the map shows another place');
  const player = tags.find((tag) => opens(tag, 'audio'));
  const audio = player ? fileOf(player.attrs.src ?? '') : null;
  demand(audio !== undefined, 'an unknown audio address');
  return { photo: avatar(tags), audio, stories: nestedStories(tags) };
}

export interface SpeakerPage {
  photo: V1File | null;
  stories: number[];
  /** YYYY-MM-DD */
  birthDate: string | null;
  /** Name of the place, in memory only. */
  birthplace: string | null;
}

const MONTHS =
  'January February March April May June July August September October November December'.split(
    ' '
  );

/** V1's long English date, "January 01, 1950", as YYYY-MM-DD. */
export const dateOf = (text: string): string | undefined => {
  const match = /^([A-Z][a-z]+) (\d{2}), (\d{4,})$/.exec(text);
  const month = MONTHS.indexOf(match?.[1] ?? '') + 1;
  return match && month > 0
    ? `${match[3]}-${String(month).padStart(2, '0')}-${match[2]}`
    : undefined;
};

export function speakerPage(html: string, id: number): SpeakerPage {
  const { tags } = dashboard(html, '/member/speakers/' + id);
  const start = tags.findIndex((tag) => opens(tag, 'div', 'separated'));
  const rest = tags.slice(start + 1);
  const end = rest.findIndex((tag) => tag.close && tag.name === 'div');
  demand(start >= 0 && end >= 0, 'not a speaker page');
  const shown = rest
    .slice(0, end)
    .filter((tag) => opens(tag, 'span'))
    .map((tag) => textAfter(html, tags, tag));
  // V1 prints the birth date, then the birthplace, each only when it is known.
  const birthDate = dateOf(shown[0] ?? '') ?? null;
  const places = birthDate === null ? shown : shown.slice(1);
  demand(places.length <= 1, 'unknown details in a speaker page');
  return {
    photo: avatar(tags),
    stories: nestedStories(tags),
    birthDate,
    birthplace: places[0] ?? null,
  };
}

export interface HomeStory {
  id: number;
  places: number[];
  speakers: number[];
  /** Ids of the external links. */
  links: number[];
}

export interface HomePage {
  role: string;
  stories: HomeStory[];
}

/** The map screen: a React component with all its data in one attribute. */
export function homePage(html: string): HomePage {
  if (isLoginPage(html)) throw new SignedOutError('V1 shows the login page');
  const props = tagsOf(html).find(
    (tag) => !tag.close && tag.attrs['data-react-class'] === 'App'
  )?.attrs['data-react-props'];
  demand(props, 'no map screen in the home page');
  let data: { user?: { role?: unknown }; stories?: unknown };
  try {
    data = JSON.parse(props) as typeof data;
  } catch {
    throw new LayoutError('unreadable map screen data');
  }
  demand(
    typeof data?.user?.role === 'string' && Array.isArray(data.stories),
    'incomplete map screen data'
  );
  const ids = (list: unknown): number[] => {
    demand(Array.isArray(list), 'a story without its lists');
    return list.map((item: { id?: unknown } | null) => {
      demand(isId(item?.id), 'a row without an id');
      return item.id;
    });
  };
  const rows = data.stories as Array<Record<string, unknown>>;
  const storyIds = ids(rows);
  return {
    role: data.user.role,
    stories: rows.map((story, i) => ({
      id: storyIds[i]!,
      places: ids(story.places),
      speakers: ids(story.speakers),
      links: ids(story.media_links),
    })),
  };
}
