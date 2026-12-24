/**
 * Browser test: the public Explore client against the V2 API (#430).
 *
 *   npm run e2e:explore
 *
 * Synthetic data only. The browser can reach the two local servers and nothing
 * else. It runs the client twice:
 *
 * 1. without request interception, so the browser's own CORS preflight reaches
 *    V2. Outside hosts do not resolve, so the map stays empty.
 * 2. with interception, for everything else: map and player CDN requests are
 *    answered by stubs, and any other host fails the run. Playwright answers
 *    preflights itself here, so this pass says nothing about CORS.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chromium,
  type BrowserContext,
  type Locator,
  type Page,
  type Response,
} from 'playwright-core';
import { buildClient, serveDirectory, type ClientPin } from './build.js';
import {
  COMMUNITY,
  HIDDEN_TEXT,
  PLACES,
  RICH_STORY,
  SPEAKERS,
  STORIES,
  seed,
  type Seeded,
} from './seed.js';

const here = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = join(here, '../..');
const API_PORT = Number(process.env.EXPLORE_E2E_API_PORT ?? 4600);
const CLIENT_PORT = Number(process.env.EXPLORE_E2E_CLIENT_PORT ?? 4601);
// Two host names, so the browser treats the API as another site, as it will be
// for the public client. Same-host origins would hide CORS and CORP mistakes.
const API = `http://127.0.0.1:${API_PORT}`;
const CLIENT = `http://localhost:${CLIENT_PORT}`;

/* ----------------------------------------------------------------- cleanup */

const closers: (() => Promise<void>)[] = [];
let closing: Promise<void> | undefined;

/** Registers how to undo a start. After shutdown began, undoes it at once. */
function defer(close: () => Promise<void>): void {
  if (closing) void close();
  else closers.push(close);
}

/** Closes whatever was started, newest first. Safe to call twice. */
function closeAll(): Promise<void> {
  closing ??= (async () => {
    for (const close of closers.reverse())
      await close().catch((error) => console.error(describe(error)));
  })();
  return closing;
}

for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const)
  process.on(signal, () => {
    void closeAll().then(() => process.exit(code));
  });

/** Stops a child and waits until it has exited. */
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 15_000);
  await exited;
  clearTimeout(force);
}

/* ------------------------------------------------------------------ server */

async function startApi(work: string): Promise<Seeded> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'development',
    HONO_PORT: String(API_PORT),
    DATABASE_URL: join(work, 'explore-e2e.sqlite'),
    HONO_STORAGE_ROOT: join(work, 'uploads'),
    // The Node server reads HONO_CORS_ORIGINS; Workers read CORS_ORIGINS.
    HONO_CORS_ORIGINS: CLIENT,
  };
  // Run in the work directory: the config loader reads .env files from the
  // current directory, and a developer's must not reach this server.
  const node = (script: string) => [
    '--import',
    import.meta.resolve('tsx'),
    join(repositoryRoot, script),
  ];
  execFileSync('node', node('src/db/migrate.ts'), {
    cwd: work,
    env,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const seeded = await seed(env.DATABASE_URL!, env.HONO_STORAGE_ROOT!);
  // Another process on the port would answer the health check in our place.
  if (await responds(`${API}/health`))
    throw new Error(`port ${API_PORT} is already in use`);
  const server = spawn('node', node('src/hono-server.ts'), {
    cwd: work,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  defer(() => stop(server));
  const log = createWriteStream(join(work, 'api.log'));
  server.stdout!.pipe(log);
  server.stderr!.pipe(log);
  for (let attempt = 0; attempt < 120; attempt++) {
    if (server.exitCode !== null) break;
    if (await responds(`${API}/health`)) return seeded;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the V2 API did not start; see ${join(work, 'api.log')}`);
}

async function responds(url: string): Promise<boolean> {
  try {
    return (await fetch(url)).ok;
  } catch {
    return false;
  }
}

/* ----------------------------------------------------------------- results */

const results = { passed: 0, failed: 0, known: 0 };
let currentPage: Page;
let screenshots = '';

async function check(name: string, body: () => Promise<void>): Promise<void> {
  if (closing) return;
  try {
    await body();
    results.passed++;
    console.log(`ok      ${name}`);
  } catch (error) {
    results.failed++;
    console.log(`FAIL    ${name}\n        ${describe(error)}`);
    const file = join(screenshots, `failure-${results.failed}.png`);
    await currentPage.screenshot({ path: file }).catch(() => {});
    console.log(`        screenshot: ${file}`);
  }
}

const describe = (error: unknown) =>
  (error instanceof Error ? error.message : String(error))
    .split('\n')
    .slice(0, 12)
    .join('\n        ');

/** Retries an assertion until it holds; the client renders asynchronously. */
async function eventually(
  assertion: () => Promise<void>,
  timeout = 15_000
): Promise<void> {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await assertion();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/* ----------------------------------------------------------------- expects */

type Story = (typeof STORIES)[number];
const titlesOf = (stories: Story[]) => stories.map((s) => s.title);
const newestFirst = (stories: Story[]) =>
  [...stories].sort((a, b) => b.created - a.created);
const SORTS: [label: string, titles: string[]][] = [
  ['A-Z', titlesOf(STORIES)],
  ['Z-A', titlesOf(STORIES).reverse()],
  [
    'Recently Updated',
    titlesOf([...STORIES].sort((a, b) => b.updated - a.updated)),
  ],
  ['Most Recent', titlesOf(newestFirst(STORIES))],
];

/* ------------------------------------------------------------ page helpers */

async function loadedImages(images: Locator, count: number): Promise<void> {
  await eventually(async () => {
    const widths = await images.evaluateAll((nodes) =>
      nodes.map((node) => {
        const image = node as HTMLImageElement;
        return image.complete ? image.naturalWidth : 0;
      })
    );
    assert.equal(widths.length, count, 'number of images');
    assert.ok(
      widths.every((width) => width > 0),
      `an image did not load: ${JSON.stringify(widths)}`
    );
  });
}

/** Presses the player's play button and waits for real decoded playback. */
async function plays(player: Locator, kind: 'audio' | 'video'): Promise<void> {
  await player.locator('button[data-plyr="play"]').first().click();
  const media = player.locator(kind);
  await eventually(async () => {
    const state = await media.evaluate((node) => {
      const element = node as HTMLMediaElement;
      return {
        time: element.currentTime,
        duration: element.duration,
        width: (node as HTMLVideoElement).videoWidth ?? 0,
        error: element.error?.code ?? null,
      };
    });
    assert.equal(state.error, null, `${kind} element error`);
    assert.ok(state.time > 0, `${kind} did not advance`);
    assert.ok(state.duration > 1, `${kind} duration ${state.duration}`);
    if (kind === 'video') assert.equal(state.width, 160);
  });
}

const storyTitles = (page: Page) =>
  page.locator('[data-story-id] h2').allTextContents();

interface StoryRequests {
  pending: number;
  changedAt: number;
  last?: Response;
}
const storyRequests = new WeakMap<Page, StoryRequests>();

/** Follows the story list requests of a page, from its first one. */
function followStoryRequests(page: Page): void {
  const state: StoryRequests = { pending: 0, changedAt: Date.now() };
  storyRequests.set(page, state);
  const isList = (url: string) => new URL(url).pathname.endsWith('/stories');
  const change = (url: string, by: number) => {
    if (!isList(url)) return;
    state.pending += by;
    state.changedAt = Date.now();
  };
  page.on('request', (request) => change(request.url(), 1));
  page.on('requestfinished', (request) => change(request.url(), -1));
  page.on('requestfailed', (request) => change(request.url(), -1));
  page.on('response', (response) => {
    // A preflight has no body.
    if (isList(response.url()) && response.request().method() === 'GET')
      state.last = response;
  });
}

const scrollToListEnd = (page: Page) =>
  page
    .locator('#paginationObserver')
    .scrollIntoViewIfNeeded({ timeout: 1000 })
    .catch(() => {});

/**
 * The list loads ten stories at a time, as it is scrolled into view. It must
 * hold the expected titles, stop asking for more, and still hold them then.
 */
async function allStoryTitles(page: Page, expected: string[]): Promise<void> {
  await eventually(async () => {
    await scrollToListEnd(page);
    assert.deepEqual(await storyTitles(page), expected);
  });
  const state = storyRequests.get(page)!;
  await eventually(async () => {
    await scrollToListEnd(page);
    assert.ok(
      state.pending === 0 && Date.now() - state.changedAt > 700,
      'the story list never stops loading'
    );
  }, 8_000);
  assert.deepEqual(await storyTitles(page), expected);
  const { meta } = (await state.last!.json()) as {
    meta: { total: number; hasNextPage: boolean };
  };
  assert.deepEqual(
    { total: meta.total, hasNextPage: meta.hasNextPage },
    { total: expected.length, hasNextPage: false },
    'meta of the last page'
  );
}

/** Waits for the map to draw one marker per place (no clusters in the seed). */
async function markers(page: Page, count: number): Promise<void> {
  await eventually(async () => {
    assert.equal(await page.locator('.tsMarker').count(), count, 'map markers');
  });
}

async function openCommunity(page: Page): Promise<void> {
  await page.goto(`${CLIENT}/community/${COMMUNITY.river.slug}`);
  await page.getByRole('button', { name: 'Start Exploring' }).click();
  await page.locator('[data-story-id]').first().waitFor();
}

async function choose(control: Locator, option: string): Promise<void> {
  await control.click();
  await control
    .page()
    .getByRole('option', { name: option, exact: true })
    .click();
}

/** Hovers markers until the popup of the named place opens. */
async function openPopup(page: Page, name: string): Promise<number> {
  const all = page.locator('.tsMarker');
  let found = -1;
  await eventually(async () => {
    for (let index = 0; index < (await all.count()); index++) {
      await page.mouse.move(0, 0);
      await all.nth(index).dispatchEvent('mouseenter');
      const heading = page.locator('.tsPopup h1');
      const title = await heading
        .textContent({ timeout: 1000 })
        .catch(() => null);
      if (title === name) {
        found = index;
        return;
      }
    }
    assert.fail(`no marker opens a popup named ${name}`);
  });
  return found;
}

/* ----------------------------------------------------------- observations */

/** Console errors and failed requests, or only those about one origin. */
function watchProblems(context: BrowserContext, origin = ''): string[] {
  const problems: string[] = [];
  const add = (text: string) => {
    if (text.includes(origin)) problems.push(text);
  };
  context.on('console', (message) => {
    if (message.type() === 'error')
      add(`console: ${message.text()} ${message.location().url}`);
  });
  context.on('weberror', (error) =>
    add(`page error: ${error.error().message}`)
  );
  context.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText ?? '';
    // A media element or a page change cancels its own requests.
    if (reason !== 'net::ERR_ABORTED')
      add(`request failed: ${request.url()} ${reason}`);
  });
  context.on('response', (response) => {
    if (response.status() >= 400)
      add(`HTTP ${response.status()}: ${response.url()}`);
  });
  return problems;
}

interface Answer {
  url: string;
  body?: string;
  unreadable?: string;
}

/** Keeps every /explore answer. One that cannot be read is not a clean one. */
function recordAnswers(context: BrowserContext, answers: Promise<Answer>[]) {
  context.on('response', (response) => {
    const url = response.url();
    if (!url.startsWith(`${API}/explore/`)) return;
    answers.push(
      response.text().then(
        (body) => ({ url, body }),
        (error: unknown) => ({ url, unreadable: describe(error) })
      )
    );
  });
}

const preflights = async (work: string) =>
  (await readFile(join(work, 'api.log'), 'utf8'))
    .split('\n')
    .filter((line) => line.includes('"method":"OPTIONS"')).length;

const cards = (page: Page) =>
  page.locator('a.communityItem h3').allTextContents();
const visible = [COMMUNITY.river.name, COMMUNITY.mountain.name];

/**
 * The client with nothing between it and V2: no route handler, so the browser
 * sends its own preflights and enforces CORS and CORP on the answers.
 */
async function realNetworkPass(
  context: BrowserContext,
  work: string,
  answers: Promise<Answer>[]
): Promise<void> {
  context.setDefaultTimeout(15_000);
  // Errors about outside hosts are expected here: they do not resolve.
  const problems = watchProblems(context, API);
  recordAnswers(context, answers);
  const page = await context.newPage();
  currentPage = page;
  followStoryRequests(page);

  await check('real CORS preflight: list, stories and media', async () => {
    const before = await preflights(work);
    await page.goto(CLIENT);
    await eventually(async () => assert.deepEqual(await cards(page), visible));
    await openCommunity(page);
    await allStoryTitles(page, titlesOf(newestFirst(STORIES)));
    await page
      .locator('[data-story-id]', { hasText: RICH_STORY.title })
      .click();
    await page.getByText(RICH_STORY.description).waitFor();
    await loadedImages(page.locator('img[alt="media"]'), 1);
    await plays(page.locator('.plyr--audio').first(), 'audio');
    await eventually(async () =>
      assert.ok(
        (await preflights(work)) > before,
        'V2 logged no preflight, so this pass proves nothing about CORS'
      )
    );
    assert.deepEqual(problems, []);
  });
}

/* -------------------------------------------------------------------- main */

async function run(): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), 'explore-e2e-'));
  screenshots = join(work, 'screenshots');
  await mkdir(screenshots);
  console.log(`work directory: ${work}`);

  const pin = JSON.parse(
    await readFile(join(here, 'client.json'), 'utf8')
  ) as ClientPin;
  console.log(`building explore-terrastories at ${pin.commit}`);
  const dist = buildClient(pin, `${API}/explore`, defer);
  const web = await serveDirectory(dist, CLIENT_PORT);
  defer(async () => {
    web.closeAllConnections();
    await new Promise((resolve) => web.close(resolve));
  });
  const seeded = await startApi(work);

  const browser = await chromium.launch({
    ...(process.env.EXPLORE_E2E_BROWSER
      ? { executablePath: process.env.EXPLORE_E2E_BROWSER }
      : { channel: 'chrome' }),
    // This script closes the browser itself, with everything else.
    handleSIGINT: false,
    handleSIGTERM: false,
    args: [
      // A system proxy would resolve names despite the rule below.
      '--no-proxy-server',
      // No outside name resolves, with or without request interception.
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      // A software GPU, so the map draws on a machine without one.
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
    ],
  });

  defer(() => browser.close());

  const options = {
    locale: 'en-US',
    viewport: { width: 1280, height: 900 },
    serviceWorkers: 'block',
  } as const;
  const answers: Promise<Answer>[] = [];
  const direct = await browser.newContext(options);
  await realNetworkPass(direct, work, answers);
  await direct.close();

  const context = await browser.newContext(options);
  context.setDefaultTimeout(15_000);

  const outside: string[] = [];
  const stubbed = new Set<string>();
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === API || url.origin === CLIENT) return route.continue();
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (url.hostname === 'api.protomaps.com') {
      stubbed.add(url.hostname);
      if (url.pathname.endsWith('.json'))
        return route.fulfill({
          headers,
          json: {
            tilejson: '3.0.0',
            tiles: ['https://api.protomaps.com/stub/{z}/{x}/{y}.mvt'],
            minzoom: 0,
            maxzoom: 15,
          },
        });
      return route.fulfill({ headers, body: '' });
    }
    // The client's media player loads its icons and a blank clip from its
    // own CDN. That is the client's doing, whichever server it talks to.
    if (url.hostname === 'cdn.plyr.io') {
      stubbed.add(url.hostname);
      return url.pathname.endsWith('.svg')
        ? route.fulfill({
            headers,
            contentType: 'image/svg+xml',
            body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
          })
        : route.fulfill({
            headers,
            contentType: 'video/webm',
            path: join(here, 'media/video.webm'),
          });
    }
    if (url.hostname === 'protomaps.github.io') {
      stubbed.add(url.hostname);
      return route.fulfill({ headers, body: '' });
    }
    outside.push(url.href);
    return route.abort();
  });
  const problems = watchProblems(context);
  recordAnswers(context, answers);

  const page = await context.newPage();
  currentPage = page;
  followStoryRequests(page);
  const search = () => page.getByPlaceholder('Search for a community');

  await check('community list shows only public communities', async () => {
    await page.goto(CLIENT);
    await eventually(async () => assert.deepEqual(await cards(page), visible));
    await loadedImages(page.locator('a.communityItem img.staticMapBox'), 1);
    await page.locator('a.communityItem canvas').first().waitFor();
  });
  await check('community search finds a name in any letter case', async () => {
    await search().fill('mOUNTain');
    await eventually(async () =>
      assert.deepEqual(await cards(page), [COMMUNITY.mountain.name])
    );
  });
  await check('community search never finds hidden ones', async () => {
    for (const name of [COMMUNITY.secret.name, COMMUNITY.closed.name]) {
      await search().fill(name);
      await page.getByText('There are no Communities').waitFor();
      assert.deepEqual(await cards(page), []);
      await search().fill('');
      await eventually(async () =>
        assert.deepEqual(await cards(page), visible)
      );
    }
  });

  await check('community page: intro, branding and map', async () => {
    await page.goto(CLIENT);
    await page
      .locator('a.communityItem', { hasText: COMMUNITY.river.name })
      .click();
    await page.getByText(COMMUNITY.river.description).waitFor();
    await loadedImages(page.locator('img[alt="sponsor"]'), 1);
    await loadedImages(page.locator(`img[alt="${COMMUNITY.river.name}"]`), 1);
    await page.locator('.maplibregl-canvas').first().waitFor();
    await markers(page, 3);
  });

  await check('story list: newest first, all pages', async () => {
    await page.getByRole('button', { name: 'Start Exploring' }).click();
    await allStoryTitles(page, titlesOf(newestFirst(STORIES)));
    // Only the story with media has a preview picture.
    await loadedImages(page.locator('img.previewImage'), 1);
  });

  for (const [label, expected] of SORTS) {
    await check(`sort: ${label}`, async () => {
      await openCommunity(page);
      const sort = page.locator('.controlsGroup > div').first();
      // Leave the default first, so that choosing it is a real change.
      if (label === 'Most Recent') {
        await choose(sort, 'A-Z');
        await allStoryTitles(page, titlesOf(STORIES));
      }
      await choose(sort, label);
      await allStoryTitles(page, expected);
    });
  }

  const filters: [string, string, (story: Story) => boolean][] = [
    ['Places', PLACES.bear.name, (s) => s.place === 'bear'],
    ['Region', PLACES.cedar.region, (s) => s.place === 'cedar'],
    ['Type of place', PLACES.eagle.typeOfPlace, (s) => s.place === 'eagle'],
    ['Speakers', SPEAKERS.bento.name, (s) => s.speaker === 'bento'],
    ['Topic', 'Weaving', (s) => s.topic === 'Weaving'],
    ['Language', 'es', (s) => s.language === 'es'],
    // Eleven stories: the filtered list has a second page.
    ['Language', 'en', (s) => s.language === 'en'],
    ['Speaker Community', SPEAKERS.ana.affiliation, (s) => s.speaker === 'ana'],
  ];
  const selects = () => page.locator('.filterSelect');
  for (const [category, option, matches] of filters) {
    await check(`filter: ${category} = ${option}`, async () => {
      await openCommunity(page);
      await choose(selects().nth(0), category);
      await choose(selects().nth(1), option);
      const expected = newestFirst(STORIES).filter(matches);
      await allStoryTitles(page, titlesOf(expected));
      await markers(page, new Set(expected.map((s) => s.place)).size);
    });
  }
  await check('filter: two values, then clear', async () => {
    await openCommunity(page);
    await choose(selects().nth(0), 'Topic');
    await choose(selects().nth(1), 'Weaving');
    await choose(selects().nth(1), 'Songs');
    await allStoryTitles(
      page,
      titlesOf(
        newestFirst(STORIES).filter((s) =>
          ['Weaving', 'Songs'].includes(s.topic)
        )
      )
    );
    // The first select's clear button is its first indicator.
    await selects()
      .nth(0)
      .locator('[aria-hidden="true"]')
      .first()
      .dispatchEvent('mousedown', { button: 0 });
    await allStoryTitles(page, titlesOf(newestFirst(STORIES)));
  });
  await check('filter and sort together', async () => {
    await openCommunity(page);
    await choose(selects().nth(0), 'Speakers');
    await choose(selects().nth(1), SPEAKERS.ana.name);
    await choose(page.locator('.controlsGroup > div').first(), 'Z-A');
    await allStoryTitles(
      page,
      titlesOf(STORIES.filter((s) => s.speaker === 'ana')).reverse()
    );
  });

  await check('map point: popup with photo and place-name audio', async () => {
    await openCommunity(page);
    await markers(page, 3);
    await page.waitForTimeout(2500); // the popup ignores a moving map
    await openPopup(page, PLACES.cedar.name);
    const popup = page.locator('.tsPopup');
    await popup.getByText(PLACES.cedar.region).waitFor();
    await loadedImages(popup.locator(`img[alt="${PLACES.cedar.name}"]`), 1);
    await plays(popup.locator('.plyr--audio'), 'audio');
    await popup.locator(`img[alt="${PLACES.cedar.name}"]`).click();
    const lightbox = page.locator(`img[alt="${PLACES.cedar.name}"]`).last();
    await page.getByText(`About ${PLACES.cedar.name}.`).waitFor();
    await loadedImages(lightbox, 1);
  });

  await check('map points: each place where it lies', async () => {
    await openCommunity(page);
    await markers(page, 3);
    await page.waitForTimeout(2500);
    const at: Record<string, { x: number; y: number }> = {};
    for (const [key, place] of Object.entries(PLACES)) {
      const index = await openPopup(page, place.name);
      const box = await page.locator('.tsMarker').nth(index).boundingBox();
      at[key] = { x: box!.x, y: box!.y };
    }
    const keys = Object.keys(PLACES) as (keyof typeof PLACES)[];
    const sorted = (by: (key: keyof typeof PLACES) => number) =>
      [...keys].sort((a, b) => by(a) - by(b));
    assert.deepEqual(
      sorted((key) => at[key]!.x),
      sorted((key) => PLACES[key].longitude),
      'west to east'
    );
    assert.deepEqual(
      sorted((key) => at[key]!.y),
      sorted((key) => -PLACES[key].latitude),
      'north to south'
    );
  });

  await check('place page: details and its stories', async () => {
    await openCommunity(page);
    await markers(page, 3);
    await page.waitForTimeout(2500);
    const index = await openPopup(page, PLACES.bear.name);
    await page.locator('.tsMarker').nth(index).dispatchEvent('click');
    await page.getByText(`About ${PLACES.bear.name}.`).first().waitFor();
    await allStoryTitles(
      page,
      titlesOf(newestFirst(STORIES).filter((s) => s.place === 'bear'))
    );
    await page.getByRole('link', { name: 'Stories' }).click();
    await allStoryTitles(page, titlesOf(newestFirst(STORIES)));
  });

  await check('story: text, place, speaker and image', async () => {
    await openCommunity(page);
    await page
      .locator('[data-story-id]', { hasText: RICH_STORY.title })
      .click();
    await page.getByText(RICH_STORY.description).waitFor();
    const story = STORIES.find((s) => s.title === RICH_STORY.title)!;
    await page.getByText(PLACES[story.place].name).first().waitFor();
    // The speaker list shows portraits until it is opened.
    await page.locator('#speakerList').click();
    const speakers = page.locator('#speakerList');
    await speakers.getByText(SPEAKERS[story.speaker].name).waitFor();
    await speakers.getByText(SPEAKERS[story.speaker].affiliation).waitFor();
    // Only Ana has a birth date and birthplace in the seed.
    assert.equal(story.speaker, 'ana');
    await speakers.getByText(/1950/).waitFor();
    await speakers.getByText(PLACES.bear.name).waitFor();
    await page.getByText(story.topic, { exact: true }).first().waitFor();
    await loadedImages(page.locator('img[alt="media"]'), 1);
    // Without a photo the client shows its own drawing, which also loads.
    const portrait = page.locator('#speakerList img');
    const source = await portrait.getAttribute('src');
    assert.ok(
      source?.startsWith(
        `${API}/v2/public/communities/${COMMUNITY.river.slug}/media/`
      ),
      `the speaker portrait is not V2 media: ${source?.slice(0, 80)}`
    );
    await loadedImages(portrait, 1);
    await markers(page, 1);
  });
  await check('story: audio plays', async () => {
    await plays(page.locator('.plyr--audio').first(), 'audio');
  });
  await check('story: video plays', async () => {
    await plays(page.locator('.plyr--video').first(), 'video');
  });

  await check('no hidden text in any API answer or page', async () => {
    const recorded = await Promise.all(answers);
    assert.ok(recorded.length > 20, 'too few API answers were recorded');
    assert.deepEqual(
      recorded.filter((answer) => answer.body === undefined),
      [],
      'an answer could not be read'
    );
    const seen = [
      ...recorded.map((answer) => answer.body!),
      await page.content(),
    ];
    for (const text of HIDDEN_TEXT)
      assert.ok(
        !seen.some((body) => body.includes(text)),
        `hidden text was served: ${text}`
      );
    assert.ok(
      !seen.some((body) => body.includes('synthetic-never-real')),
      'an unexposed map token was served'
    );
  });

  await check('no unexpected console errors or failed requests', async () => {
    assert.deepEqual(problems, []);
  });

  // From here the 404 answers are the point: exactly these two reports of
  // the one address are expected, and nothing else.
  for (const hidden of [COMMUNITY.secret, COMMUNITY.closed]) {
    await check(`direct address of ${hidden.slug}: not found`, async () => {
      const address = `${API}/explore/communities/${hidden.slug}`;
      await page.goto('about:blank');
      problems.length = 0;
      const answer = page.waitForResponse(address);
      await page.goto(`${CLIENT}/community/${hidden.slug}`);
      assert.equal((await answer).status(), 404);
      await page.getByText('Oops, wrong turn!').waitFor();
      const content = await page.content();
      assert.ok(!content.includes(hidden.name), 'its name is on the page');
      const expected = [
        `HTTP 404: ${address}`,
        `console: Failed to load resource: the server responded with a status of 404 (Not Found) ${address}`,
      ];
      await eventually(async () =>
        assert.deepEqual([...problems].sort(), expected)
      );
    });
  }
  await check('direct API addresses of hidden rows: 404', async () => {
    const secret = `/explore/communities/${COMMUNITY.secret.slug}`;
    const open = `/explore/communities/${COMMUNITY.river.slug}`;
    const served: string[] = [];
    for (const path of [
      secret,
      `${secret}/stories`,
      `${secret}/stories/${seeded.secretStoryId}`,
      `${secret}/places/${seeded.secretPlaceId}`,
      `${open}/stories/${seeded.secretStoryId}`,
      `${open}/stories/${seeded.restrictedStoryId}`,
      `${open}/places/${seeded.restrictedPlaceId}`,
      `${open}/stories/${seeded.membersStoryId}`,
      `${open}/places/${seeded.membersPlaceId}`,
      `/v2/public/communities/${COMMUNITY.secret.slug}/media/${seeded.secretFileId}`,
      `/v2/public/communities/${COMMUNITY.river.slug}/media/${seeded.secretFileId}`,
    ]) {
      const { status } = await fetch(`${API}${path}`);
      if (status !== 404) served.push(`${status} ${path}`);
    }
    assert.deepEqual(served, []);
  });

  await check('nothing left the machine', async () => {
    assert.deepEqual(outside, []);
    assert.ok(stubbed.has('api.protomaps.com'), 'the map asked for no tiles');
  });
  console.log(
    `\n${results.passed} passed, ${results.failed} failed. API log: ${join(work, 'api.log')}`
  );
  process.exitCode = results.failed ? 1 : 0;
}

try {
  // Everything that starts registers its cleanup first, so a failure at any
  // step closes what is already running.
  await run();
} finally {
  await closeAll();
}
