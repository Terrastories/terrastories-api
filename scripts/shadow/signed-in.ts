/**
 * Signed-in read comparison of the private V1 (Rails, HTML) with V2 (#433,
 * check 2 of #426): what viewer, member, editor and admin each see.
 *
 *   SHADOW_ACCOUNTS='[{"role":"viewer","login":"…","password":"…"}, …]' \
 *     npm run shadow:signed-in -- --v1 URL --v2 URL --out FILE
 *     [--accounts-file FILE] [--media-origin URL] [--delay-ms N] [--timeout-ms N]
 *
 * For each role it compares the lists, the map screen, searches and filters,
 * then asks both sides for every record that any role saw on either side, so
 * that a record hidden from a role must be refused by both. Files are compared
 * by their bytes, and each file's address is tried with each role. The searches
 * leave words from real titles and names in the request logs of both servers
 * (docs/CONTRACTS.md).
 *
 * Exit 0: no unexplained difference; 1: differences, or something could not be
 * read or compared; 2: the run did not happen or did not finish. Records and
 * output hold routes, roles, counts, record ids, V2 file ids and fingerprints:
 * never names, titles, search words, accounts or V1 file addresses.
 */
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  fingerprint,
  type Difference,
  type Route,
  type Shape,
} from './compare.js';
import { convertedTo, RefusedError, type Side } from './crawl.js';
import {
  codeOf,
  readAccounts,
  ReadError,
  V1Session,
  V2Session,
  type Account,
  type Code,
  type FileRead,
  type Role,
} from './signed-in-session.js';
import {
  dateOf,
  KINDS,
  listPage,
  placePage,
  speakerPage,
  storyPage,
  type HomePage,
  type Kind,
  type ListPage,
  type V1File,
} from './v1-pages.js';
import {
  v2Community,
  v2Ids,
  v2Place,
  v2Points,
  v2Speaker,
  v2Story,
  type V2File,
  type V2Story,
} from './v2-rows.js';

export type SignedInRoute =
  | 'sign-in'
  | 'home' // V1's map screen, with V2's story list
  | 'filters' // the places and speakers that story filters offer
  | 'search'
  | Kind
  | 'story'
  | 'place'
  | 'speaker'
  | 'media';

interface Where {
  route: SignedInRoute;
  role?: Role;
  id?: number;
}

/** compare.ts's record, for one role, with the ids that differ. */
export interface SignedInRecord extends Omit<Difference, 'route'> {
  route: SignedInRoute;
  role: Role;
  /** How many rows, relations or files differ. */
  count: number;
  /** Record ids; for files a V2 file id, or a fingerprint of V1's. */
  ids: Array<number | string>;
  fingerprint: string;
  request: Where;
}

export interface SignedInFailure extends Where {
  side?: Side;
  code: Code;
}

/** Why V1's maps leave out a record that V2 lists. */
export type MapCause =
  | 'story-without-speaker'
  | 'story-without-mapped-place'
  | 'place-of-such-a-story'
  | 'place-of-an-interview'
  | 'place-without-coordinates';

export interface SignedInReport {
  requests: number;
  /** Not differences: V2 records that V1's own rule keeps off its maps. */
  mapRule: Array<{ role: Role; cause: MapCause; ids: number[] }>;
  /** Rows seen on each side, and on both. */
  lists: Array<{
    route: SignedInRoute;
    role: Role;
    path: string;
    v1: number;
    v2: number;
    both: number;
  }>;
  /** Direct addresses that both sides served, and that both refused. */
  details: Array<{ role: Role; route: Kind; served: number; refused: number }>;
  /** Distinct files with equal bytes, and pairs V2 serves converted. */
  files: { equal: number; converted: number; addresses: number };
  records: SignedInRecord[];
  failures: SignedInFailure[];
}

export interface SignedInOptions {
  v1: string;
  v2: string;
  accounts: Account[];
  mediaOrigins?: string[];
  delayMs?: number;
  timeoutMs?: number;
  /** Rows asked of V1 per list page; doubled until V1 links no next page. */
  v1PageSize?: number;
  /** Search words taken from each kind of record and story audience. */
  searchSamples?: number;
  /** Places and speakers whose filtered story list is also compared. */
  filterSamples?: number;
}

const ROUTE_OF = {
  stories: 'story',
  places: 'place',
  speakers: 'speaker',
} as const;
const V1_MAX_PAGE = 1_000_000;

const without = <T>(a: Iterable<T>, b: Iterable<T>) => {
  const other = new Set(b);
  return [...new Set(a)].filter((x) => !other.has(x));
};
/** What a has more of than b, each value as often as it is left over. */
const surplus = <T>(a: Iterable<T>, b: Iterable<T>) => {
  const left = [...b];
  return [...a].filter((x) => {
    const at = left.indexOf(x);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
};
/** Lost and new values, apart from those that are only repeated differently. */
const changes = <T>(v1: T[], v2: T[]) =>
  (
    [
      ['missing', surplus(v1, v2), v2],
      ['extra', surplus(v2, v1), v1],
    ] as const
  ).flatMap(([direction, all, other]) => {
    const known = new Set(other);
    return [
      { direction, all: all.filter((x) => !known.has(x)) },
      { direction, all: all.filter((x) => known.has(x)), query: 'repeated' },
    ].filter((change) => change.all.length > 0);
  });
const numeric = (ids: number[]) => ids.sort((a, b) => a - b);
const plain = (name: string) =>
  name.normalize('NFC').replace(/\s+/g, ' ').trim();
const idsOf = (rows: Array<{ id: number }> | undefined) =>
  (rows ?? []).map((row) => row.id);

/**
 * Search words from names and titles. Letters and digits only, so that both
 * sides search for the same plain word.
 */
export function searchWords(texts: string[], samples: number): string[] {
  const words = [
    ...new Set(
      texts.flatMap((text) =>
        text
          .normalize('NFC')
          .split(/\s+/)
          .filter((word) => /^[\p{L}\p{N}]{3,40}$/u.test(word))
      )
    ),
  ].sort();
  const step = Math.max(1, words.length / samples);
  return Array.from(
    { length: Math.min(samples, words.length) },
    (_, i) => words[Math.floor(i * step)]!
  );
}

/** A file's name without the extension that a conversion changes. */
const stemOf = (name: string, extension: RegExp) =>
  // V1 writes these characters as "-" in a file's address.
  plain(name.replace(extension, '')).replace(/[\u202E%$|:;/<>?*"\\]/g, '-');
const v1Stem = ({ path }: V1File) => {
  try {
    return stemOf(
      decodeURIComponent(path.slice(path.lastIndexOf('/') + 1)),
      /\.(svg|svgz|mpg|mpeg|mpe|m2p|vob)$/i
    );
  } catch {
    return undefined;
  }
};
const v2Stem = ({ name }: V2File) =>
  name === undefined ? undefined : stemOf(name, /\.(png|webm)$/i);

interface Persona {
  role: Role;
  v1: V1Session;
  v2: V2Session;
  /** Files as this role got them. Never shared between roles. */
  files: Map<string, FileRead>;
  /** Records that this role saw on each side, in any list or relation. */
  seen: Record<Side, Record<Kind, Set<number>>>;
  /** Records asked for by address. */
  asked: Record<Kind, Set<number>>;
  /** Records that both sides refused by address, with the statuses. */
  refused: Array<{ kind: Kind; id: number } & Record<Side, number>>;
}
const idSets = (): Record<Kind, Set<number>> => ({
  stories: new Set(),
  places: new Set(),
  speakers: new Set(),
});

/** What a persona's sign-in and first reads returned. */
interface Opened {
  persona: Persona;
  home: HomePage;
  first: ListPage;
  communityId: number;
  own: ReturnType<typeof v2Community>;
}

export async function compareSignedIn(
  options: SignedInOptions
): Promise<SignedInReport> {
  const {
    delayMs = 50,
    timeoutMs = 30_000,
    v1PageSize = 500,
    searchSamples = 3,
    filterSamples = 3,
  } = options;
  const report: SignedInReport = {
    requests: 0,
    mapRule: [],
    lists: [],
    details: [],
    files: { equal: 0, converted: 0, addresses: 0 },
    records: [],
    failures: [],
  };
  const pause = () => new Promise((done) => setTimeout(done, delayMs));

  const record = (
    where: Where & { role: Role },
    d: Omit<Difference, 'route' | 'verdict'> & {
      verdict?: Difference['verdict'];
    },
    ids: Array<number | string>,
    count = ids.length
  ) => {
    const { route, role } = where;
    const difference = { verdict: 'unexplained' as const, ...d };
    report.records.push({
      ...difference,
      route,
      role,
      count,
      ids,
      // The role is part of what makes a finding the same finding.
      fingerprint: fingerprint({
        ...difference,
        route: route as Route,
        query: 'role=' + role + (d.query ? ' ' + d.query : ''),
      }),
      request: where,
    });
  };

  /** What only V1 has and what only V2 has are separate records. */
  const recordRows = (
    where: Where & { role: Role },
    path: string,
    missing: number[],
    extra: number[],
    sizes: [number, number],
    query?: string
  ) => {
    for (const [direction, ids] of [
      ['missing', missing],
      ['extra', extra],
    ] as const)
      if (ids.length > 0)
        record(
          where,
          {
            step: 'value',
            kind: 'rows',
            path,
            v1: { type: 'ids', length: sizes[0] },
            v2: { type: 'ids', length: sizes[1] },
            direction,
            ...(query ? { query } : {}),
          },
          numeric(ids)
        );
  };

  const compareRows = (
    where: Where & { role: Role },
    path: string,
    v1: number[],
    v2: number[],
    query?: string
  ) => {
    for (const { direction, all, ...only } of changes(v1, v2))
      recordRows(
        where,
        path,
        direction === 'missing' ? all : [],
        direction === 'extra' ? all : [],
        [v1.length, v2.length],
        [query, 'query' in only ? only.query : ''].filter(Boolean).join(' ')
      );
    return {
      v1: v1.length,
      v2: v2.length,
      both: v1.length - surplus(v1, v2).length,
    };
  };

  /** Names are compared by how often each occurs; only counts are recorded. */
  const compareNames = (
    where: Where & { role: Role; id: number },
    path: string,
    v1: string[],
    v2: string[]
  ) => {
    const [mine, theirs] = [v1.map(plain), v2.map(plain)];
    for (const { all, ...change } of changes(mine, theirs))
      record(
        where,
        {
          step: 'value',
          kind: 'rows',
          path,
          v1: { type: 'names', length: mine.length },
          v2: { type: 'names', length: theirs.length },
          ...change,
        },
        [where.id],
        all.length
      );
  };

  const offMap = new Map<string, Set<number>>();
  const explain = (role: Role, cause: MapCause, ids: number[]) => {
    if (ids.length === 0) return;
    const key = role + ' ' + cause;
    if (!offMap.has(key)) {
      offMap.set(key, new Set());
      report.mapRule.push({ role, cause, ids: [] });
    }
    for (const id of ids) offMap.get(key)!.add(id);
    report.mapRule.find((r) => r.role === role && r.cause === cause)!.ids =
      numeric([...offMap.get(key)!]);
  };

  const compareStatus = (
    where: Where & { role: Role },
    v1: number,
    v2: number,
    ids: Array<number | string>
  ) =>
    record(
      where,
      {
        step: 'status',
        kind: 'status',
        path: '',
        v1: { type: 'status', status: v1 },
        v2: { type: 'status', status: v2 },
      },
      ids
    );

  /** undefined: it failed, and the failure is in the report. */
  const attempt = async <T>(
    where: Where,
    side: Side,
    work: () => Promise<T>
  ): Promise<T | undefined> => {
    try {
      return await work();
    } catch (error) {
      report.failures.push({ ...where, side, code: codeOf(error) });
      return undefined;
    }
  };

  /** One request at a time per server. */
  const both = async <A, B>(
    where: Where,
    v1: () => Promise<A>,
    v2: () => Promise<B>
  ) => {
    await pause();
    return Promise.all([attempt(where, 'v1', v1), attempt(where, 'v2', v2)]);
  };

  /** A whole V1 list in one page: pages could shift when rows tie. */
  const v1List = async (
    session: V1Session,
    page: Kind | 'search',
    query: Record<string, string> = {}
  ): Promise<ListPage> => {
    for (let limit = v1PageSize; limit <= V1_MAX_PAGE; limit *= 2) {
      const params = new URLSearchParams({ ...query, limit: String(limit) });
      const read = await session.page('/member/' + page + '?' + params);
      if (read.refused) throw new ReadError('unexpected-status');
      const list = listPage(read.body, page);
      if (list.next === undefined && list.refs.length <= limit) return list;
      // A next page exists only behind a full one.
      if (list.next !== limit || list.refs.length !== limit)
        throw new ReadError('paging');
    }
    throw new ReadError('paging');
  };

  const v2List = async (
    session: V2Session,
    kind: Kind,
    query: Record<string, string> = {}
  ) => {
    const read = await session.list(kind, query);
    if (read.refused) throw new ReadError('unexpected-status');
    return read.body;
  };

  const requested = { onRequest: () => void report.requests++ };
  const personas: Persona[] = options.accounts.map((account) => ({
    role: account.role,
    v1: new V1Session(account, {
      base: options.v1,
      timeoutMs,
      mediaOrigins: options.mediaOrigins,
      ...requested,
    }),
    v2: new V2Session(account, {
      base: options.v2,
      timeoutMs,
      mediaOrigins: options.mediaOrigins,
      ...requested,
    }),
    files: new Map(),
    seen: { v1: idSets(), v2: idSets() },
    asked: idSets(),
    refused: [],
  }));

  /** Every record that any role saw anywhere, to ask for with every role. */
  const known = idSets();
  const see = (
    { seen }: Persona,
    side: Side,
    kind: Kind,
    ids: Iterable<number>
  ) => {
    for (const id of ids) {
      known[kind].add(id);
      seen[side][kind].add(id);
    }
  };
  const seeStory = (persona: Persona, story: V2Story) => {
    const { interviewer, interviewLocation: at } = story;
    see(persona, 'v2', 'places', idsOf(story.places));
    see(persona, 'v2', 'places', at === null ? [] : [at]);
    see(persona, 'v2', 'speakers', idsOf(story.speakers));
    see(persona, 'v2', 'speakers', interviewer ? [interviewer.id] : []);
  };
  /** Dates, as V1 prints them, that are the name of a place. */
  const datedPlaces = new Set<string>();
  const words = new Map<string, Set<string>>();
  const learn = (group: string, text: unknown) => {
    if (typeof text !== 'string') return;
    const texts = words.get(group) ?? new Set<string>();
    words.set(group, texts.add(text));
  };
  const seenOnBoth = new Set<Kind | 'search'>();

  // ---- sign-in ---------------------------------------------------------------
  const signIn = async (persona: Persona): Promise<Opened | undefined> => {
    const { role, v1, v2 } = persona;
    const [home, communityId] = await both(
      { route: 'sign-in', role },
      () => v1.signIn(),
      () => v2.signIn()
    );
    if (!home || !communityId) return undefined;

    const [first, own] = await both(
      { route: 'sign-in', role },
      () => v1List(v1, 'stories'),
      async () => {
        const read = await v2.json('/v2/community');
        if (read.refused) throw new ReadError('unexpected-status');
        return v2Community(read.body.data);
      }
    );
    if (!first || !own) return undefined;
    return { persona, home, first, communityId, own };
  };

  // ---- lists, map screen and filters ---------------------------------------
  const lists = async ({ persona, home, first, own }: Opened) => {
    const { role, v1, v2 } = persona;
    let shares = false;
    for (const kind of KINDS) {
      const where = { route: kind, role };
      const [a, b] = await both(
        where,
        async () => (kind === 'stories' ? first : v1List(v1, kind)),
        async () => {
          const read = await v2List(v2, kind);
          return {
            rows: read.rows,
            stories: kind === 'stories' ? read.rows.map(v2Story) : [],
            points: v2Ids(read.points),
          };
        }
      );
      if (a) see(persona, 'v1', kind, idsOf(a.refs));
      if (b) see(persona, 'v2', kind, idsOf(b.rows as Array<{ id: number }>));
      for (const story of b?.stories ?? []) seeStory(persona, story);
      for (const row of b?.rows ?? []) {
        learn(kind + ' ' + String(row.visibility), row.title ?? row.name);
        const date = kind === 'places' && dateOf(plain(String(row.name)));
        if (date) datedPlaces.add(date);
      }
      if (!a || !b) continue;
      const listed = b.rows.map((row) => row.id as number);
      const counts = compareRows(where, 'id', idsOf(a.refs), listed);
      report.lists.push({ ...where, path: 'id', ...counts });
      if (counts.both > 0) seenOnBoth.add(kind);
      if (counts.both > 0 && kind !== 'speakers') shares = true;
      if (kind !== 'stories') continue;

      const map = { route: 'home' as const, role };
      const shown = home.stories;
      const byId = new Map(b.stories.map((story) => [story.id, story]));
      // V1 shows only stories with a speaker and a place that has coordinates
      // (home_controller.rb, place.rb). The same rule on V2's stories:
      const cause = (story: V2Story): MapCause | undefined =>
        story.speakers.length === 0
          ? 'story-without-speaker'
          : story.places.some((place) => place.mapped)
            ? undefined
            : 'story-without-mapped-place';
      const shownIds = idsOf(shown);
      const expected = b.stories.filter((story) => !cause(story));
      const left = b.stories.filter(
        (story) => cause(story) && !shownIds.includes(story.id)
      );
      for (const story of left) explain(role, cause(story)!, [story.id]);
      // V1 shows it, and V2's data says that it cannot.
      const unproven = shownIds.filter((id) => {
        const story = byId.get(id);
        return story && cause(story);
      });
      const mappedOf = (stories: V2Story[]) =>
        new Set(
          stories.flatMap((story) =>
            idsOf(story.places.filter((place) => place.mapped))
          )
        );
      const onMap = mappedOf(
        b.stories.filter((story) => !left.includes(story))
      );
      const v1Points = [...new Set(shown.flatMap((story) => story.places))];
      const offOnly = without(mappedOf(left), [...onMap, ...v1Points]);
      explain(role, 'place-of-such-a-story', offOnly);
      const interviewOnly = interviewPoints(role, b.stories, b.points, [
        ...onMap,
        ...offOnly,
        ...v1Points,
      ]);
      recordRows(
        map,
        'stories',
        unproven,
        [],
        [shown.length, expected.length],
        'rule'
      );
      see(persona, 'v1', 'stories', shownIds);
      see(persona, 'v1', 'places', v1Points);
      see(
        persona,
        'v1',
        'speakers',
        shown.flatMap((story) => story.speakers)
      );
      report.lists.push({
        ...map,
        path: 'stories',
        ...compareRows(
          map,
          'stories',
          without(shownIds, unproven),
          idsOf(expected)
        ),
      });
      report.lists.push({
        ...map,
        path: 'points',
        ...compareRows(
          map,
          'points',
          v1Points,
          without(b.points, [...offOnly, ...interviewOnly])
        ),
      });
      for (const story of shown) {
        const row = byId.get(story.id);
        if (!row) continue;
        const at = { ...map, id: story.id };
        const speakers = idsOf(row.speakers);
        compareRows(at, 'stories[].speakers', story.speakers, speakers);
        compareRows(at, 'stories[].places', story.places, mapped(role, row));
        compareRows(at, 'stories[].links', story.links, row.links);
      }
    }

    // V1 states its community by name only. Without a common record, nothing
    // shows that this role's accounts belong to the same one.
    if (!shares)
      report.failures.push({
        route: 'sign-in',
        role,
        code: 'nothing-compared',
      });

    for (const path of ['places', 'speakers'] as const) {
      const where = { route: 'filters' as const, role };
      const offered = first.options![path];
      see(persona, 'v1', path, offered);
      see(persona, 'v2', path, own[path]);
      report.lists.push({
        ...where,
        path,
        ...compareRows(where, path, offered, own[path]),
      });
    }
  };

  /** The story's places that V1 shows; the others are explained. */
  const mapped = (role: Role, story: V2Story) => {
    const off = story.places.filter((place) => !place.mapped);
    explain(role, 'place-without-coordinates', idsOf(off));
    return idsOf(story.places.filter((place) => place.mapped));
  };

  /** V2's points that are only the place of an interview: V1 maps none. */
  const interviewPoints = (
    role: Role,
    stories: V2Story[],
    points: number[],
    others: number[]
  ) => {
    const at = stories.map((story) => story.interviewLocation);
    const only = without(points, others).filter((id) => at.includes(id));
    explain(role, 'place-of-an-interview', only);
    return only;
  };

  // ---- searches ------------------------------------------------------------
  const searches = async (persona: Persona, terms: string[]) => {
    const { role, v1, v2 } = persona;
    const where = { route: 'search' as const, role };
    const found = Object.fromEntries(
      KINDS.map((kind) => [
        kind,
        {
          v1: 0,
          v2: 0,
          both: 0,
          missing: new Set<number>(),
          extra: new Set<number>(),
        },
      ])
    ) as Record<
      Kind,
      {
        v1: number;
        v2: number;
        both: number;
        missing: Set<number>;
        extra: Set<number>;
      }
    >;
    for (const search of terms) {
      const [a, b] = await both(
        where,
        () => v1List(v1, 'search', { search }),
        async () => {
          const rows = {} as Record<Kind, number[]>;
          for (const kind of KINDS)
            rows[kind] = (await v2List(v2, kind, { search })).rows.map(
              (row) => row.id as number
            );
          return rows;
        }
      );
      if (!a || !b) continue;
      for (const kind of KINDS) {
        const mine = new Set(idsOf(a.refs.filter((ref) => ref.kind === kind)));
        const theirs = new Set(b[kind]);
        see(persona, 'v1', kind, mine);
        see(persona, 'v2', kind, theirs);
        const sum = found[kind];
        const missing = without(mine, theirs);
        for (const id of missing) sum.missing.add(id);
        for (const id of without(theirs, mine)) sum.extra.add(id);
        sum.v1 += mine.size;
        sum.v2 += theirs.size;
        sum.both += mine.size - missing.length;
      }
    }
    for (const kind of KINDS) {
      const { missing, extra, ...counts } = found[kind];
      recordRows(where, kind, [...missing], [...extra], [counts.v1, counts.v2]);
      report.lists.push({ ...where, path: kind, ...counts });
      if (counts.both > 0) seenOnBoth.add('search');
    }
  };

  // ---- files ---------------------------------------------------------------
  /** Files found to be the same one, to try with every role. */
  const pairs = new Map<
    string,
    { where: Where; v1: V1File; v2: string; bytes: Record<Side, string> }
  >();
  const nameOf = ({ blob }: V1File) =>
    createHash('sha256').update(blob).digest('hex').slice(0, 12);
  const mediaPath = (fileId: string) =>
    '/v2/media/' + encodeURIComponent(fileId);
  /** The whole file as this role gets it, read once for each role. */
  const readFile = async (persona: Persona, side: Side, address: string) => {
    const key = side + ' ' + address;
    const known = persona.files.get(key);
    if (known) return known;
    await pause();
    const read = await persona[side].file(address, true);
    if (read.digest !== undefined) persona.files.set(key, read);
    return read;
  };

  const compareFiles = async (
    persona: Persona,
    where: Where & { role: Role },
    path: string,
    shownV1: Array<V1File | null>,
    shownV2: V2File[]
  ) => {
    for (const file of shownV1)
      if (!file)
        report.failures.push({
          ...where,
          side: 'v1',
          code: 'media-unidentified',
        });
    const digest = async (side: Side, address: string) => {
      const read = await attempt(where, side, () =>
        readFile(persona, side, address)
      );
      if (read && read.status !== 200)
        report.failures.push({ ...where, side, code: 'media-unavailable' });
      return read;
    };
    const mine: Array<{ file: V1File; read?: FileRead }> = [];
    for (const file of shownV1.filter((f) => f !== null))
      mine.push({ file, read: await digest('v1', file.path) });
    let theirs: Array<V2File & { read?: FileRead }> = [];
    for (const file of shownV2)
      theirs.push({
        ...file,
        read: await digest('v2', mediaPath(file.fileId)),
      });

    // Already in the failures: a file that was not read differs from nothing.
    if ([...mine, ...theirs].some(({ read }) => read?.digest === undefined))
      return;

    const pair = (a: (typeof mine)[number], b: (typeof theirs)[number]) => {
      theirs = theirs.filter((other) => other !== b);
      const key = a.file.blob + ' ' + b.fileId;
      const isNew = !pairs.has(key);
      if (isNew)
        pairs.set(key, {
          where,
          v1: a.file,
          v2: b.fileId,
          bytes: { v1: a.read!.digest!, v2: b.read!.digest! },
        });
      return isNew;
    };
    /** The type V2 must have converted this file to, if it must. */
    const target = (a: (typeof mine)[number]) =>
      convertedTo({ v1: a.file.path, v2: '', path: '' }, a.read!.type);
    let left = mine.filter((a) => {
      const b = theirs.find(
        ({ read }) =>
          read?.digest !== undefined && read.digest === a.read?.digest
      );
      if (!b) return true;
      const isNew = pair(a, b);
      if (target(a))
        record(
          where,
          {
            step: 'content-type',
            kind: 'content-type',
            path,
            v1: { type: a.read!.type },
            v2: { type: 'unconverted' },
          },
          [b.fileId]
        );
      else if (isNew) report.files.equal++;
      return false;
    });
    // A converted file cannot have V1's bytes. It is the same attachment when
    // the record has one file for this purpose, or when its name says so. The
    // name must be unique among all files, also those with equal bytes.
    const only = shownV1.length === 1 && shownV2.length === 1;
    const convertedFrom = (a: (typeof mine)[number]) => {
      if (path !== 'media') return only ? theirs[0] : undefined;
      const stem = v1Stem(a.file);
      return stem !== undefined &&
        shownV2.filter((b) => v2Stem(b) === stem).length === 1 &&
        mine.filter((other) => v1Stem(other.file) === stem).length === 1
        ? theirs.find((b) => v2Stem(b) === stem)
        : undefined;
    };
    left = left.filter((a) => {
      const type = target(a);
      const b = convertedFrom(a);
      if (!type || b?.read?.type !== type) return true;
      if (pair(a, b)) report.files.converted++;
      record(
        where,
        {
          step: 'content-type',
          kind: 'content-type',
          path,
          v1: { type: a.read!.type },
          v2: { type },
          verdict: 'allowed',
          reason: 'convertedType',
        },
        [b.fileId]
      );
      return false;
    });
    const shapes: { v1: Shape; v2: Shape } = {
      v1: { type: 'files', length: shownV1.length },
      v2: { type: 'files', length: shownV2.length },
    };
    const changed = Math.min(left.length, theirs.length);
    if (changed > 0)
      record(
        where,
        { step: 'value', kind: 'bytes', path, ...shapes },
        theirs.map((b) => b.fileId),
        changed
      );
    for (const [direction, ids] of [
      ['missing', left.slice(changed).map((a) => nameOf(a.file))],
      ['extra', theirs.slice(changed).map((b) => b.fileId)],
    ] as const)
      if (ids.length > 0)
        record(
          where,
          { step: 'value', kind: 'rows', path, ...shapes, direction },
          ids
        );
  };

  // ---- direct addresses ----------------------------------------------------
  const details = async (persona: Persona, kind: Kind) => {
    const { role, v1, v2 } = persona;
    const readRow = {
      stories: (data: unknown) => ({
        story: v2Story(data),
        points: v2Points(data),
      }),
      places: (data: unknown) => ({ place: v2Place(data) }),
      speakers: (data: unknown) => ({ speaker: v2Speaker(data) }),
    };
    let totals = report.details.find(
      (one) => one.role === role && one.route === kind
    );
    if (!totals) {
      totals = { role, route: kind, served: 0, refused: 0 };
      report.details.push(totals);
    }
    let samples = filterSamples - persona.asked[kind].size;
    const readers = {
      stories: storyPage,
      places: placePage,
      speakers: speakerPage,
    };
    for (const id of numeric(without(known[kind], persona.asked[kind]))) {
      persona.asked[kind].add(id);
      const where = { route: ROUTE_OF[kind], role, id };
      const [a, b] = await both(
        where,
        async () => {
          const read = await v1.page('/member/' + kind + '/' + id);
          return read.refused
            ? read
            : { ...read, page: readers[kind](read.body, id) };
        },
        async () => {
          const read = await v2.json('/v2/' + kind + '/' + id);
          if (read.refused) return read;
          if (read.body.data.id !== id) throw new ReadError('layout');
          return { ...read, row: readRow[kind](read.body.data) };
        }
      );
      if (!a || !b) continue;
      if (a.refused || b.refused) {
        if (a.refused && b.refused) {
          totals.refused++;
          persona.refused.push({ kind, id, v1: a.status, v2: b.status });
        } else compareStatus(where, a.status, b.status, [id]);
        continue;
      }
      totals.served++;
      const files = (path: string, one: V1File | null, other: V2File | null) =>
        compareFiles(
          persona,
          where,
          path,
          one ? [one] : [],
          other ? [other] : []
        );
      const { page } = a;
      const { row } = b;
      if ('speakers' in page && 'story' in row) {
        const { story, points } = row;
        see(persona, 'v1', 'places', page.places);
        seeStory(persona, story);
        compareRows(where, 'places', page.places, mapped(role, story));
        // Each side has one marker for a place, however often it is related.
        const markers = [...new Set(page.places)];
        const others = [...markers, ...idsOf(story.places)];
        const interview = interviewPoints(role, [story], points, others);
        compareRows(
          where,
          'points',
          markers,
          points.filter((point) => !interview.includes(point))
        );
        const names = story.speakers.map(({ name }) => name);
        compareNames(where, 'speakers', page.speakers, names);
        compareNames(
          where,
          'interviewer',
          page.interviewer === null ? [] : [page.interviewer],
          story.interviewer === null ? [] : [story.interviewer.name]
        );
        await compareFiles(persona, where, 'media', page.media, story.files);
        continue;
      }

      if ('audio' in page && 'place' in row) {
        await compareFiles(
          persona,
          where,
          'photo',
          page.photo ? [page.photo] : [],
          row.place.photos
        );
        await files('audio', page.audio, row.place.audio);
      } else if ('birthDate' in page && 'speaker' in row) {
        await files('photo', page.photo, row.speaker.photo);
        // V1 prints a birth date and a birthplace alike, so a lone date is a
        // birth date only when no birthplace could have that name.
        const { birthplace } = row.speaker;
        const ambiguous =
          page.birthDate !== null &&
          page.birthplace === null &&
          (datedPlaces.has(page.birthDate) ||
            dateOf(plain(birthplace ?? '')) !== undefined);
        if (ambiguous)
          report.failures.push({
            ...where,
            side: 'v1',
            code: 'ambiguous-birth',
          });
        for (const path of ['birthDate', 'birthplace'] as const) {
          if (ambiguous) break;
          const [mine, theirs] = [page[path], row.speaker[path]];
          if (plain(mine ?? '') === plain(theirs ?? '')) continue;
          const shape = (value: string | null) => ({
            type: value === null ? 'null' : 'string',
          });
          record(
            where,
            {
              step: 'value',
              kind: 'value',
              path,
              v1: shape(mine),
              v2: shape(theirs),
              ...(theirs === null ? { direction: 'missing' } : {}),
              ...(mine === null ? { direction: 'extra' } : {}),
            },
            [id]
          );
        }
      } else throw new Error('a page and a row of different kinds');
      see(persona, 'v1', 'stories', page.stories);
      const filter = { [ROUTE_OF[kind]]: String(id) };
      const sampled = samples-- > 0;
      const [filtered, stories] = await both(
        where,
        async () => (sampled ? v1List(v1, 'stories', filter) : undefined),
        () => v2List(v2, 'stories', filter)
      );
      if (!stories) continue;
      // V2's filtered list holds each story once, so V1's cards count once.
      const theirs = stories.rows.map((row) => row.id as number);
      see(persona, 'v2', 'stories', theirs);
      see(persona, 'v1', 'stories', idsOf(filtered?.refs));
      compareRows(where, 'stories', [...new Set(page.stories)], theirs);
      if (filtered)
        compareRows(
          where,
          'stories',
          [...new Set(idsOf(filtered.refs))],
          theirs,
          'filter'
        );
    }
  };

  // ---- file addresses ------------------------------------------------------
  const addresses = async (persona: Persona) => {
    const { role } = persona;
    for (const pair of pairs.values()) {
      const { where: owner, v1: file, v2: fileId, bytes } = pair;
      const where = { route: 'media' as const, role, id: owner.id };
      const [a, b] = await both(
        where,
        () => readFile(persona, 'v1', file.path),
        () => readFile(persona, 'v2', mediaPath(fileId))
      );
      if (!a || !b) continue;
      const strange = (['v1', 'v2'] as const).filter(
        (side) => ![200, 403, 404].includes((side === 'v1' ? a : b).status)
      );
      for (const side of strange)
        report.failures.push({ ...where, side, code: 'unexpected-status' });
      if (strange.length > 0) continue;
      report.files.addresses++;
      if ((a.status === 200) !== (b.status === 200))
        compareStatus(where, a.status, b.status, [fileId]);
      else if (
        a.status === 200 &&
        (a.digest !== bytes.v1 || b.digest !== bytes.v2)
      )
        record(
          where,
          {
            step: 'value',
            kind: 'bytes',
            path: '',
            v1: { type: a.digest === bytes.v1 ? 'same' : 'other' },
            v2: { type: b.digest === bytes.v2 ? 'same' : 'other' },
          },
          [fileId]
        );
    }
  };

  const opened: Opened[] = [];
  for (const persona of personas) {
    const one = await signIn(persona);
    if (one) opened.push(one);
  }
  // Records of two communities must never be compared as one.
  const community = ({ communityId, first, own }: Opened) =>
    [communityId, plain(first.community), plain(own.name)] as const;
  const [id, name] = opened[0] ? community(opened[0]) : [];
  if (
    opened.some((one) => {
      const [theirId, v1Name, v2Name] = community(one);
      return theirId !== id || v1Name !== name || v2Name !== name;
    })
  )
    throw new RefusedError(
      'the accounts must all belong to one community, the same on both sides'
    );
  for (const one of opened) await lists(one);
  let active = opened.map(({ persona }) => persona);

  const terms = [
    ...new Set(
      [...words.keys()]
        .sort()
        .flatMap((group) => searchWords([...words.get(group)!], searchSamples))
    ),
  ];
  for (const persona of active) await searches(persona, terms);

  // Again while a record page names a record that no list did.
  const isPending = ({ asked }: Persona) =>
    KINDS.some((kind) => without(known[kind], asked[kind]).length > 0);
  while (active.some(isPending)) {
    const renewed: Persona[] = [];
    for (const persona of active) {
      const where = { route: 'sign-in' as const, role: persona.role };
      if (!(await attempt(where, 'v1', () => persona.v1.signIn()))) continue;
      renewed.push(persona);
      for (const kind of KINDS) await details(persona, kind);
    }
    active = renewed;
  }
  // A side that showed a record to a role must also open it for that role.
  for (const { role, seen, refused } of personas)
    for (const { kind, id, ...status } of refused) {
      const shape = (side: Side) => ({
        type: seen[side][kind].has(id) ? 'seen' : 'not seen',
        status: status[side],
      });
      if (seen.v1[kind].has(id) || seen.v2[kind].has(id))
        record(
          { route: ROUTE_OF[kind], role, id },
          {
            step: 'status',
            kind: 'status',
            path: 'listed',
            v1: shape('v1'),
            v2: shape('v2'),
          },
          [id]
        );
    }
  for (const persona of active) await addresses(persona);

  // Two empty sides agree on nothing.
  for (const route of [...KINDS, 'search'] as const)
    if (!seenOnBoth.has(route))
      report.failures.push({ route, code: 'nothing-compared' });
  if (report.files.equal === 0)
    report.failures.push({ route: 'media', code: 'nothing-compared' });
  return report;
}

export const passed = (report: SignedInReport) =>
  report.failures.length === 0 &&
  report.records.every((r) => r.verdict !== 'unexplained');

const HINTS: Partial<Record<Code, string>> = {
  'recovery-codes-required':
    'create the recovery codes of the admin account once after each load: ' +
    'docs/CONTRACTS.md, "Signed-in reads"',
};
/** Ids printed for one cause; the count is always whole. */
const SHOWN_IDS = 20;

const at = ({ route, role, id }: Where) =>
  [route, role, id !== undefined ? 'id=' + id : ''].filter(Boolean).join(' ');

export function summarize(report: SignedInReport): string[] {
  const { files, records, failures } = report;
  const unexplained = records.filter((r) => r.verdict === 'unexplained').length;
  const lines = [
    `requests: ${report.requests}`,
    `differences: allowed ${records.length - unexplained}, unexplained ${unexplained}`,
    `failures: ${failures.length}`,
    `files: ${files.equal} with equal bytes, ${files.converted} converted (bytes not proven), ${files.addresses} addresses tried`,
  ];
  for (const { role, route, path, v1, v2, both } of report.lists)
    lines.push(`${role} ${route} ${path}: V1 ${v1}, V2 ${v2}, both ${both}`);
  for (const { role, route, served, refused } of report.details)
    lines.push(
      `${role} ${route} by address: both serve ${served}, both refuse ${refused}`
    );
  for (const { role, cause, ids } of report.mapRule)
    lines.push(
      `${role} map rule: ${cause} ${ids.length} (ids ${ids.slice(0, SHOWN_IDS).join(',')}${ids.length > SHOWN_IDS ? ',…' : ''})`
    );
  const groups = new Map<string, SignedInRecord[]>();
  for (const r of records) {
    const key = r.fingerprint + ' ' + r.verdict;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  for (const [key, group] of groups) {
    const r = group[0]!;
    const total = group.reduce((sum, { count }) => sum + count, 0);
    lines.push(
      [
        key,
        'count=' + total,
        r.role,
        r.route,
        r.path || '-',
        r.kind,
        r.direction === 'missing' ? 'only V1' : '',
        r.direction === 'extra' ? 'only V2' : '',
        r.query ?? '',
        `(${r.v1.status ?? r.v1.type} / ${r.v2.status ?? r.v2.type})`,
        'first: ' + (r.request.id ?? r.ids[0]),
      ]
        .filter(Boolean)
        .join(' ')
    );
  }
  for (const failure of failures)
    lines.push(
      ['failed', failure.side ?? '', failure.code, at(failure)]
        .filter(Boolean)
        .join(' ')
    );
  for (const code of new Set(failures.map((failure) => failure.code)))
    if (HINTS[code]) lines.push(HINTS[code]);
  return lines;
}

const USAGE =
  'usage: shadow:signed-in --v1 URL --v2 URL --out FILE [--summary FILE] ' +
  '[--accounts-file FILE] [--media-origin URL] [--delay-ms N] [--timeout-ms N]; ' +
  'without --accounts-file the accounts are read from SHADOW_ACCOUNTS';

export async function run(
  argv: string[],
  print: (line: string) => void = console.log,
  env: Record<string, string | undefined> = process.env
): Promise<number> {
  try {
    // parseArgs errors repeat the input, so they are not printed.
    const { values } = parseArgs({
      args: argv,
      options: {
        v1: { type: 'string' },
        v2: { type: 'string' },
        out: { type: 'string' },
        summary: { type: 'string' },
        'accounts-file': { type: 'string' },
        'media-origin': { type: 'string', multiple: true },
        'delay-ms': { type: 'string' },
        'timeout-ms': { type: 'string' },
      },
    });
    const number = (value: string | undefined, min: number, max: number) => {
      if (value === undefined) return undefined;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < min || parsed > max)
        throw new RefusedError(USAGE);
      return parsed;
    };
    if (!values.v1 || !values.v2 || !values.out) throw new RefusedError(USAGE);
    const report = await compareSignedIn({
      v1: values.v1,
      v2: values.v2,
      accounts: await readAccounts(
        values['accounts-file'],
        env.SHADOW_ACCOUNTS
      ),
      mediaOrigins: values['media-origin'],
      delayMs: number(values['delay-ms'], 0, 60_000),
      timeoutMs: number(values['timeout-ms'], 1, 600_000),
    });
    await writeFile(
      values.out,
      report.records.map((r) => JSON.stringify(r) + '\n').join('')
    );
    // Only a finished comparison writes a summary; a refused or unfinished
    // run leaves any path given here untouched for the caller to truncate.
    if (values.summary)
      await writeFile(
        values.summary,
        JSON.stringify({
          failures: report.failures.length,
          unexplained: report.records.filter((r) => r.verdict === 'unexplained')
            .length,
        }) + '\n'
      );
    for (const line of summarize(report)) print(line);
    return passed(report) ? 0 : 1;
  } catch (error) {
    print(
      error instanceof RefusedError
        ? error.message
        : (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')
          ? USAGE
          : 'comparison did not finish'
    );
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await run(process.argv.slice(2));
