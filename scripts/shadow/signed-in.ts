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
 * by their bytes, and each file's address is tried with each role.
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

export interface SignedInReport {
  requests: number;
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

interface V2File {
  fileId: string;
}

interface Persona {
  role: Role;
  v1: V1Session;
  v2: V2Session;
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
    v1: Iterable<number>,
    v2: Iterable<number>,
    query?: string
  ) => {
    const [a, b] = [new Set(v1), new Set(v2)];
    recordRows(
      where,
      path,
      without(a, b),
      without(b, a),
      [a.size, b.size],
      query
    );
    return { v1: a.size, v2: b.size, both: a.size - without(a, b).length };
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
  }));

  /** Every record that any role saw anywhere, to ask for with every role. */
  const known = {
    stories: new Set<number>(),
    places: new Set<number>(),
    speakers: new Set<number>(),
  };
  const see = (kind: Kind, ids: Iterable<number>) => {
    for (const id of ids) known[kind].add(id);
  };
  const words = new Map<string, Set<string>>();
  const learn = (group: string, text: unknown) => {
    if (typeof text !== 'string') return;
    const texts = words.get(group) ?? new Set<string>();
    words.set(group, texts.add(text));
  };
  const seenOnBoth = new Set<Kind | 'search'>();

  // ---- lists, map screen and filters ---------------------------------------
  const lists = async ({ role, v1, v2 }: Persona): Promise<boolean> => {
    const [home, signed] = await both<HomePage, true>(
      { route: 'sign-in', role },
      () => v1.signIn(),
      async () => {
        await v2.signIn();
        return true;
      }
    );
    if (!home || !signed) return false;

    const [first, own] = await both(
      { route: 'sign-in', role },
      () => v1List(v1, 'stories'),
      async () => {
        const read = await v2.json('/v2/community');
        if (read.refused) throw new ReadError('unexpected-status');
        const { name, filters } = read.body.data;
        if (typeof name !== 'string' || !Array.isArray(filters))
          throw new ReadError('layout');
        return { name, filters: filters as Array<Record<string, unknown>> };
      }
    );
    if (!first || !own) return false;
    if (plain(first.community) !== plain(own.name)) {
      report.failures.push({ route: 'sign-in', role, code: 'wrong-community' });
      return false;
    }

    for (const kind of KINDS) {
      const where = { route: kind, role };
      const [a, b] = await both(
        where,
        async () => (kind === 'stories' ? first : v1List(v1, kind)),
        () => v2List(v2, kind)
      );
      if (a) see(kind, idsOf(a.refs));
      if (b) see(kind, idsOf(b.rows as Array<{ id: number }>));
      for (const row of b?.rows ?? [])
        learn(kind + ' ' + String(row.visibility), row.title ?? row.name);
      if (!a || !b) continue;
      const v2Ids = b.rows.map((row) => row.id as number);
      const counts = compareRows(where, 'id', idsOf(a.refs), v2Ids);
      report.lists.push({ ...where, path: 'id', ...counts });
      if (counts.both > 0) seenOnBoth.add(kind);
      if (kind !== 'stories') continue;

      const map = { route: 'home' as const, role };
      const shown = home.stories;
      see('stories', idsOf(shown));
      see(
        'places',
        shown.flatMap((story) => story.places)
      );
      see(
        'speakers',
        shown.flatMap((story) => story.speakers)
      );
      report.lists.push({
        ...map,
        path: 'stories',
        ...compareRows(map, 'stories', idsOf(shown), v2Ids),
      });
      report.lists.push({
        ...map,
        path: 'points',
        ...compareRows(
          map,
          'points',
          shown.flatMap((story) => story.places),
          b.points.map((point) => point.id as number)
        ),
      });
      const byId = new Map(b.rows.map((row) => [row.id as number, row]));
      for (const story of shown) {
        const row = byId.get(story.id);
        if (!row) continue;
        const at = { ...map, id: story.id };
        for (const [path, mine, theirs] of [
          ['stories[].speakers', story.speakers, row.speakers],
          ['stories[].places', story.places, row.places],
          ['stories[].links', story.links, row.externalMediaLinks],
        ] as const) {
          if (Array.isArray(theirs)) compareRows(at, path, mine, idsOf(theirs));
          else report.failures.push({ ...at, side: 'v2', code: 'layout' });
        }
      }
    }

    for (const [path, category] of [
      ['places', 'place'],
      ['speakers', 'speaker'],
    ] as const) {
      const where = { route: 'filters' as const, role };
      const offered = first.options![path];
      see(path, offered);
      report.lists.push({
        ...where,
        path,
        ...compareRows(
          where,
          path,
          offered,
          own.filters
            .filter((option) => option.category === category)
            .map((option) => option.value as number)
        ),
      });
    }
    return true;
  };

  // ---- searches ------------------------------------------------------------
  const searches = async ({ role, v1, v2 }: Persona, terms: string[]) => {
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
        see(kind, mine);
        see(kind, theirs);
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
  const cache = {
    v1: new Map<string, FileRead>(),
    v2: new Map<string, FileRead>(),
  };
  /** Files found to be the same one, to try with every role. */
  const pairs = new Map<string, { where: Where; v1: V1File; v2: string }>();
  const nameOf = ({ blob }: V1File) =>
    createHash('sha256').update(blob).digest('hex').slice(0, 12);
  const mediaPath = (fileId: string) =>
    '/v2/media/' + encodeURIComponent(fileId);

  const compareFiles = async (
    { v1, v2 }: Persona,
    where: Where & { role: Role },
    path: string,
    shownV1: Array<V1File | null>,
    shownV2: V2File[]
  ) => {
    if (shownV2.some((file) => typeof file?.fileId !== 'string')) {
      report.failures.push({ ...where, side: 'v2', code: 'layout' });
      return;
    }
    for (const file of shownV1)
      if (!file)
        report.failures.push({
          ...where,
          side: 'v1',
          code: 'media-unidentified',
        });
    const digest = async (side: Side, key: string, address: string) => {
      const known = cache[side].get(key);
      if (known) return known;
      await pause();
      const read = await attempt(where, side, () =>
        (side === 'v1' ? v1 : v2).file(address, true)
      );
      if (read) cache[side].set(key, read);
      if (read && read.status !== 200)
        report.failures.push({ ...where, side, code: 'media-unavailable' });
      return read;
    };
    const mine: Array<{ file: V1File; read?: FileRead }> = [];
    for (const file of shownV1.filter((f) => f !== null))
      mine.push({ file, read: await digest('v1', file.blob, file.path) });
    let theirs: Array<{ fileId: string; read?: FileRead }> = [];
    for (const { fileId } of shownV2)
      theirs.push({
        fileId,
        read: await digest('v2', fileId, mediaPath(fileId)),
      });

    // Already in the failures: a file that was not read differs from nothing.
    if ([...mine, ...theirs].some(({ read }) => read?.digest === undefined))
      return;

    const pair = (a: (typeof mine)[number], b: (typeof theirs)[number]) => {
      theirs = theirs.filter((other) => other !== b);
      const key = a.file.blob + ' ' + b.fileId;
      const isNew = !pairs.has(key);
      if (isNew) pairs.set(key, { where, v1: a.file, v2: b.fileId });
      return isNew;
    };
    let left = mine.filter((a) => {
      const b = theirs.find(
        ({ read }) =>
          read?.digest !== undefined && read.digest === a.read?.digest
      );
      if (b && pair(a, b)) report.files.equal++;
      return !b;
    });
    // A converted file cannot have V1's bytes; only its type is known.
    left = left.filter((a) => {
      const type =
        a.read &&
        convertedTo({ v1: a.file.path, v2: '', path: '' }, a.read.type);
      const b = type && theirs.find(({ read }) => read?.type === type);
      if (!b) return true;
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
    const totals = { role, route: kind, served: 0, refused: 0 };
    report.details.push(totals);
    let samples = filterSamples;
    const readers = {
      stories: storyPage,
      places: placePage,
      speakers: speakerPage,
    };
    for (const id of numeric([...known[kind]])) {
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
          if (!read.refused && read.body.data.id !== id)
            throw new ReadError('layout');
          return read;
        }
      );
      if (!a || !b) continue;
      if (a.refused || b.refused) {
        if (a.refused && b.refused) totals.refused++;
        else compareStatus(where, a.status, b.status, [id]);
        continue;
      }
      totals.served++;
      const { data } = b.body;
      const files = (path: string, one: V1File | null, other: V2File | null) =>
        compareFiles(
          persona,
          where,
          path,
          one ? [one] : [],
          other ? [other] : []
        );
      const lacking = (...fields: string[]) => {
        const bad = fields.some((field) => !Array.isArray(data[field]));
        if (bad) report.failures.push({ ...where, side: 'v2', code: 'layout' });
        return bad;
      };

      if ('people' in a.page) {
        if (lacking('places', 'speakers', 'attachments')) continue;
        compareRows(where, 'places', a.page.places, idsOf(data.places));
        const names = [
          ...data.speakers,
          ...(data.interviewer ? [data.interviewer] : []),
        ].map((person: { name?: unknown }) => plain(String(person.name)));
        const shown = a.page.people.map(plain);
        for (const [direction, count] of [
          ['missing', without(shown, names).length],
          ['extra', without(names, shown).length],
        ] as const)
          if (count > 0)
            record(
              where,
              {
                step: 'value',
                kind: 'rows',
                path: 'people',
                v1: { type: 'people', length: new Set(shown).size },
                v2: { type: 'people', length: new Set(names).size },
                direction,
              },
              [id],
              count
            );
        await compareFiles(
          persona,
          where,
          'media',
          a.page.media,
          data.attachments
        );
        continue;
      }

      if ('audio' in a.page) {
        if (lacking('photos')) continue;
        await compareFiles(
          persona,
          where,
          'photo',
          a.page.photo ? [a.page.photo] : [],
          data.photos
        );
        await files('audio', a.page.audio, data.placenameAudio ?? null);
      } else {
        await files('photo', a.page.photo, data.photo ?? null);
        const known = (data.birthDate ? 1 : 0) + (data.birthplace ? 1 : 0);
        if (known !== a.page.details)
          record(
            where,
            {
              step: 'value',
              kind: 'length',
              path: 'birth',
              v1: { type: 'fields', length: a.page.details },
              v2: { type: 'fields', length: known },
              direction: a.page.details > known ? 'missing' : 'extra',
            },
            [id]
          );
      }
      const filter = { [ROUTE_OF[kind]]: String(id) };
      const sampled = samples-- > 0;
      const [filtered, stories] = await both(
        where,
        async () => (sampled ? v1List(v1, 'stories', filter) : undefined),
        () => v2List(v2, 'stories', filter)
      );
      if (!stories) continue;
      const theirs = stories.rows.map((row) => row.id as number);
      compareRows(where, 'stories', a.page.stories, theirs);
      if (filtered)
        compareRows(where, 'stories', idsOf(filtered.refs), theirs, 'filter');
    }
  };

  // ---- file addresses ------------------------------------------------------
  const addresses = async ({ role, v1, v2 }: Persona) => {
    for (const { where: owner, v1: file, v2: fileId } of pairs.values()) {
      const where = { route: 'media' as const, role, id: owner.id };
      const [a, b] = await both(
        where,
        () => v1.file(file.path, false),
        () => v2.file(mediaPath(fileId), false)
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
    }
  };

  let active: Persona[] = [];
  for (const persona of personas)
    if (await lists(persona)) active.push(persona);

  const terms = [
    ...new Set(
      [...words.keys()]
        .sort()
        .flatMap((group) => searchWords([...words.get(group)!], searchSamples))
    ),
  ];
  for (const persona of active) await searches(persona, terms);

  const renewed: Persona[] = [];
  for (const persona of active) {
    const where = { route: 'sign-in' as const, role: persona.role };
    if (!(await attempt(where, 'v1', () => persona.v1.signIn()))) continue;
    renewed.push(persona);
    for (const kind of KINDS) await details(persona, kind);
  }
  active = renewed;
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

const at = ({ route, role, id }: Where) =>
  [route, role, id !== undefined ? 'id=' + id : ''].filter(Boolean).join(' ');

export function summarize(report: SignedInReport): string[] {
  const { files, records, failures } = report;
  const unexplained = records.filter((r) => r.verdict === 'unexplained').length;
  const lines = [
    `requests: ${report.requests}`,
    `differences: allowed ${records.length - unexplained}, unexplained ${unexplained}`,
    `failures: ${failures.length}`,
    `files: ${files.equal} with equal bytes, ${files.converted} converted, ${files.addresses} addresses tried`,
  ];
  for (const { role, route, path, v1, v2, both } of report.lists)
    lines.push(`${role} ${route} ${path}: V1 ${v1}, V2 ${v2}, both ${both}`);
  for (const { role, route, served, refused } of report.details)
    lines.push(
      `${role} ${route} by address: both serve ${served}, both refuse ${refused}`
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
  return lines;
}

const USAGE =
  'usage: shadow:signed-in --v1 URL --v2 URL --out FILE [--accounts-file FILE] ' +
  '[--media-origin URL] [--delay-ms N] [--timeout-ms N]; ' +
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
