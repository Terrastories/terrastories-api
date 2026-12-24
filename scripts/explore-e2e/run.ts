/**
 * Browser test: the public Explore client against the V2 API (#430).
 *
 *   npm run e2e:explore
 *
 * Synthetic data only. The browser can reach the two local servers and nothing
 * else: map requests are answered by stubs, and any other host fails the run.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Locator, type Page } from 'playwright-core';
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

/* ------------------------------------------------------------------ server */

async function startApi(
  work: string
): Promise<{ server: ChildProcess; seeded: Seeded }> {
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
  execFileSync('node', ['--import', 'tsx', 'src/db/migrate.ts'], {
    cwd: repositoryRoot,
    env,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const seeded = await seed(env.DATABASE_URL!, env.HONO_STORAGE_ROOT!);
  // Another process on the port would answer the health check in our place.
  if (await responds(`${API}/health`))
    throw new Error(`port ${API_PORT} is already in use`);
  const server = spawn('node', ['--import', 'tsx', 'src/hono-server.ts'], {
    cwd: repositoryRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = createWriteStream(join(work, 'api.log'));
  server.stdout!.pipe(log);
  server.stderr!.pipe(log);
  for (let attempt = 0; attempt < 120; attempt++) {
    if (server.exitCode !== null) break;
    if (await responds(`${API}/health`)) return { server, seeded };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  server.kill();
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

/** The list loads ten stories at a time, as it is scrolled into view. */
async function allStoryTitles(page: Page, expected: string[]): Promise<void> {
  await eventually(async () => {
    await page
      .locator('#paginationObserver')
      .scrollIntoViewIfNeeded({ timeout: 1000 })
      .catch(() => {});
    assert.deepEqual(await storyTitles(page), expected);
  });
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

/* -------------------------------------------------------------------- main */

async function main(): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), 'explore-e2e-'));
  screenshots = join(work, 'screenshots');
  await mkdir(screenshots);
  console.log(`work directory: ${work}`);

  const pin = JSON.parse(
    await readFile(join(here, 'client.json'), 'utf8')
  ) as ClientPin;
  console.log(`building explore-terrastories at ${pin.commit}`);
  const client = buildClient(pin, `${API}/explore`);
  const web = await serveDirectory(client.dist, CLIENT_PORT);
  const { server, seeded } = await startApi(work);

  const browser = await chromium.launch({
    ...(process.env.EXPLORE_E2E_BROWSER
      ? { executablePath: process.env.EXPLORE_E2E_BROWSER }
      : { channel: 'chrome' }),
    args: [
      // Belt and braces with the route guard below: no name resolves at all.
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      // A software GPU, so the map draws on a machine without one.
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
    ],
  });

  try {
    const context = await browser.newContext({
      locale: 'en-US',
      viewport: { width: 1280, height: 900 },
      serviceWorkers: 'block',
    });
    context.setDefaultTimeout(15_000);

    const outside: string[] = [];
    const stubbed = new Set<string>();
    const problems: string[] = [];
    const apiBodies: Promise<string>[] = [];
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
    context.on('console', (message) => {
      if (message.type() === 'error')
        problems.push(`console: ${message.text()} ${message.location().url}`);
    });
    context.on('weberror', (error) =>
      problems.push(`page error: ${error.error().message}`)
    );
    context.on('requestfailed', (request) => {
      const reason = request.failure()?.errorText ?? '';
      // A media element or a page change cancels its own requests.
      if (reason !== 'net::ERR_ABORTED')
        problems.push(`request failed: ${request.url()} ${reason}`);
    });
    context.on('response', (response) => {
      if (response.status() >= 400)
        problems.push(`HTTP ${response.status()}: ${response.url()}`);
      if (response.url().startsWith(`${API}/explore/`))
        apiBodies.push(response.text().catch(() => ''));
    });

    const page = await context.newPage();
    currentPage = page;
    const cards = () => page.locator('a.communityItem h3').allTextContents();
    const visible = [COMMUNITY.river.name, COMMUNITY.mountain.name];
    const search = () => page.getByPlaceholder('Search for a community');

    await check('community list shows only public communities', async () => {
      await page.goto(CLIENT);
      await eventually(async () => assert.deepEqual(await cards(), visible));
      await loadedImages(page.locator('a.communityItem img.staticMapBox'), 1);
      await page.locator('a.communityItem canvas').first().waitFor();
    });
    await check(
      'community search finds a name in any letter case',
      async () => {
        await search().fill('mOUNTain');
        await eventually(async () =>
          assert.deepEqual(await cards(), [COMMUNITY.mountain.name])
        );
      }
    );
    await check('community search never finds hidden ones', async () => {
      for (const name of [COMMUNITY.secret.name, COMMUNITY.closed.name]) {
        await search().fill(name);
        await page.getByText('There are no Communities').waitFor();
        assert.deepEqual(await cards(), []);
        await search().fill('');
        await eventually(async () => assert.deepEqual(await cards(), visible));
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
      [
        'Speaker Community',
        SPEAKERS.ana.affiliation,
        (s) => s.speaker === 'ana',
      ],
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

    await check(
      'map point: popup with photo and place-name audio',
      async () => {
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
      }
    );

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
      await loadedImages(page.locator('#speakerList img'), 1);
      await markers(page, 1);
    });
    await check('story: audio plays', async () => {
      await plays(page.locator('.plyr--audio').first(), 'audio');
    });
    await check('story: video plays', async () => {
      await plays(page.locator('.plyr--video').first(), 'video');
    });

    await check('no hidden text in any API answer or page', async () => {
      const seen = [...(await Promise.all(apiBodies)), await page.content()];
      assert.ok(seen.length > 20, 'too few API answers were recorded');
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

    // From here the 404 answers are the point, so they are expected.
    for (const hidden of [COMMUNITY.secret, COMMUNITY.closed]) {
      await check(`direct address of ${hidden.slug}: not found`, async () => {
        problems.length = 0;
        const answer = page.waitForResponse(
          `${API}/explore/communities/${hidden.slug}`
        );
        await page.goto(`${CLIENT}/community/${hidden.slug}`);
        assert.equal((await answer).status(), 404);
        await page.getByText('Oops, wrong turn!').waitFor();
        const content = await page.content();
        assert.ok(!content.includes(hidden.name), 'its name is on the page');
        const unexpected = problems.filter((p) => !p.includes('404'));
        assert.deepEqual(unexpected, []);
      });
    }
    await check('direct API addresses of hidden rows: 404', async () => {
      const secret = `/explore/communities/${COMMUNITY.secret.slug}`;
      const open = `/explore/communities/${COMMUNITY.river.slug}`;
      for (const path of [
        secret,
        `${secret}/stories`,
        `${secret}/stories/${seeded.secretStoryId}`,
        `${secret}/places/${seeded.secretPlaceId}`,
        `${open}/stories/${seeded.secretStoryId}`,
        `${open}/stories/${seeded.restrictedStoryId}`,
        `/v2/public/communities/${COMMUNITY.secret.slug}/media/${seeded.secretFileId}`,
        `/v2/public/communities/${COMMUNITY.river.slug}/media/${seeded.secretFileId}`,
      ]) {
        const response = await fetch(`${API}${path}`);
        assert.equal(response.status, 404, path);
      }
    });

    await check('nothing left the machine', async () => {
      assert.deepEqual(outside, []);
      assert.ok(stubbed.has('api.protomaps.com'), 'the map asked for no tiles');
    });
  } finally {
    await browser.close();
    server.kill();
    web.close();
  }

  console.log(
    `\n${results.passed} passed, ${results.failed} failed. API log: ${join(work, 'api.log')}`
  );
  process.exitCode = results.failed ? 1 : 0;
}

await main();
