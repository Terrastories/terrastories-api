import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  chromium,
  type Browser,
  type Locator,
  type Page,
} from 'playwright-core';
import { afterAll, describe, expect, it } from 'vitest';
import { startLocalApp } from '../../scripts/walkthrough/local-app.js';
import { withSite } from '../site.js';
import { seedSynthetic } from '../synthetic.js';

/**
 * The page in a real Chrome (channel "chrome", headless) against the
 * synthetic API, as viewer, member, editor and admin. It is skipped when no
 * browser is there. Nothing leaves this machine: the map gets a style without
 * tiles from the test. `QA_PROTOTYPE_SHOTS=<folder>` also saves screenshots
 * of the story list, a story and the checklist at a phone and a laptop width.
 */

interface Person {
  page: Page;
  /** What the page did wrong: it threw, or the CSP refused something. */
  problems: string[];
}
/** What the page draws on the box of the map (to ask where a place is). */
interface MapBox extends HTMLElement {
  maplibre: {
    once: (name: string, done: (value?: unknown) => void) => void;
    project: (lngLat: [number, number]) => { x: number; y: number };
    getContainer: () => HTMLElement;
  };
}

const PHONE = { width: 390, height: 800 };
const LAPTOP = { width: 1280, height: 800 };
const NEWEST = [
  'How the river got its name',
  'Song of the forest',
  'Draft for editors only',
  'The old landing, with no place yet',
];
/** A title that must stay text. */
const MARK = 'Pic <img src=y onerror=window.__xss=1> end';
/** A style without tiles: the map draws, and nothing comes from outside. */
const STYLE = {
  version: 8,
  sources: {},
  layers: [
    {
      id: 'water',
      type: 'background',
      paint: { 'background-color': '#dbe7f3' },
    },
  ],
};

/**
 * Chrome for the test (channel "chrome", headless); undefined when it is not
 * there. The test is skipped then, and the output says why.
 */
async function chrome(): Promise<Browser | undefined> {
  try {
    return await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: [
        // A software GPU, so the map draws on a machine without one.
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        // The test presses play itself.
        '--autoplay-policy=no-user-gesture-required',
      ],
    });
  } catch (error) {
    const why = error instanceof Error ? error.message.split('\n')[0] : error;
    // Written by hand: the run is about to skip everything here, and a
    // console line of a skipped test is not shown.
    process.stderr.write(
      `\nSKIPPED: the page test needs Chrome (the browser "chrome" of Playwright) and it did not start.\n${why}\n\n`
    );
    return undefined;
  }
}

// The browser and the stand-in start once, before the tests are read.
const browser = await chrome();
const app = await startLocalApp({
  seedExtra: seedSynthetic,
  wrapFetch: withSite,
});
const base = app.baseUrl;
const community = (
  (await (
    await fetch(`${base}/v2/public/communities/${app.community}`)
  ).json()) as {
    data: { name: string };
  }
).data.name;
const shots = process.env.QA_PROTOTYPE_SHOTS ?? '';
if (shots) await mkdir(shots, { recursive: true });

afterAll(async () => {
  await browser?.close();
  await app.close();
});

// ---- helpers ----------------------------------------------------------------

/**
 * Waits until the element is as expected, as a browser test does, on the
 * assertions of vitest: a page draws and loads in its own time.
 */
const shows = (locator: Locator, timeout = 15_000) => ({
  count: (count: number) =>
    expect.poll(() => locator.count(), { timeout }).toBe(count),
  texts: (texts: string[]) =>
    expect.poll(() => locator.allTextContents(), { timeout }).toEqual(texts),
  text: (text: string | RegExp) =>
    typeof text === 'string'
      ? expect.poll(() => locator.textContent(), { timeout }).toBe(text)
      : expect.poll(() => locator.textContent(), { timeout }).toMatch(text),
  has: (text: string) =>
    expect.poll(() => locator.textContent(), { timeout }).toContain(text),
  value: (value: string) =>
    expect.poll(() => locator.inputValue(), { timeout }).toBe(value),
  visible: () =>
    expect.poll(() => locator.first().isVisible(), { timeout }).toBe(true),
  hidden: () =>
    expect.poll(() => locator.first().isVisible(), { timeout }).toBe(false),
  checked: (checked: boolean) =>
    expect.poll(() => locator.first().isChecked(), { timeout }).toBe(checked),
});

/** On a phone the filters are behind a line that opens them. */
const openFilters = (page: Page) =>
  page
    .locator('details.filters')
    .evaluate((node: HTMLDetailsElement) => void (node.open = true));

/** The value of "Interview place" on a story page. */
const interviewPlace = (page: Page) =>
  page
    .locator('main .facts dt', { hasText: 'Interview place' })
    .locator('xpath=following-sibling::dd[1]');

/** What the last window said in its console: a failure shows it. */
let said: string[] = [];

/** A browser window of one person. */
async function person(viewport = LAPTOP): Promise<Person> {
  const context = await browser!.newContext({ viewport, locale: 'en-GB' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: base,
  });
  const page = await context.newPage();
  const problems: string[] = [];
  said = [];
  page.on('pageerror', (error) => {
    problems.push(`the page threw: ${error.message}`);
    said.push(`pageerror: ${error.message}`);
  });
  page.on('console', (message) => {
    said.push(`console.${message.type()}: ${message.text()}`);
    if (
      message.type() === 'error' &&
      /Content Security Policy|Refused/.test(message.text())
    )
      problems.push(message.text());
  });
  page.on('dialog', (dialog) => void dialog.accept());
  await context.route(
    (url) => /^https?:$/.test(url.protocol) && url.hostname !== '127.0.0.1',
    (route) => {
      if (
        route.request().url() === 'https://tiles.openfreemap.org/styles/liberty'
      )
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify(STYLE),
        });
      problems.push(`a request left this machine: ${route.request().url()}`);
      return route.abort();
    }
  );
  return { page, problems };
}

/** Types the password and presses Sign in. */
async function typePassword(page: Page, identifier: string, password: string) {
  await page.goto(`${base}/#/stories`);
  await page.getByLabel('Sign-in name (username or email)').fill(identifier);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function signIn(page: Page, identifier: string, password: string) {
  await typePassword(page, identifier, password);
  try {
    await shows(page.locator('[data-story-id]').first(), 30_000).visible();
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : error}\nThe page said:\n${said.join('\n')}`,
      { cause: error }
    );
  }
}

async function signOut(page: Page) {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await shows(
    page.getByRole('button', { name: 'Sign in', exact: true })
  ).visible();
}

const stories = (page: Page) => page.locator('[data-story-id] h2');
const search = (page: Page, word: string) =>
  page.getByLabel('Search', { exact: true }).fill(word);

/** Waits for a picture to be seen and loaded: a lazy picture comes only then. */
async function loaded(image: Locator) {
  await image.scrollIntoViewIfNeeded();
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
}

/** Presses play and waits for the sound to move. */
async function plays(player: Locator) {
  await player.evaluate((media: HTMLMediaElement) => media.play());
  await expect
    .poll(() => player.evaluate((media: HTMLMediaElement) => media.currentTime))
    .toBeGreaterThan(0.1);
  await player.evaluate((media: HTMLMediaElement) => media.pause());
}

async function shot(page: Page, name: string) {
  if (!shots) return;
  for (const image of await page.locator('main img').all())
    await image.scrollIntoViewIfNeeded();
  await page.evaluate(() => scrollTo(0, 0));
  await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
}

const clipboard = (page: Page) =>
  page.evaluate(() => navigator.clipboard.readText());

/** Words of the synthetic community that no copy of the checklist may hold. */
const privateWords = () => [
  ...app.extra.titles,
  'Migrated story with media',
  community,
  'ana-barbara',
  'Riverbend',
  'Maria of the river',
  'Benito',
  'Place of the test',
  'Speaker of the test',
  'Story of the test',
  MARK,
  'made-by-test',
];

/** Answers the first task, copies the result, and proves the copy. */
async function copied(page: Page, role: string, tasks: number) {
  await page.getByRole('button', { name: 'Checklist' }).click();
  const panel = page.locator('#checklist');
  await shows(panel.locator('.task')).count(tasks);
  await panel.getByLabel('Works').first().check();
  await panel.getByLabel('Note').first().fill('Typed by the test.');
  await panel.getByRole('button', { name: 'Copy the result' }).click();
  await shows(panel.locator('.copy').getByRole('status')).text('Copied.');
  const text = await clipboard(page);
  expect(text).toBe(await panel.locator('.result').inputValue());
  expect(text).toContain(`Role: ${role}`);
  expect(text).toMatch(/^1\. works — note: Typed by the test\.$/m);
  expect(text).toMatch(/^Page: http:\/\/127\.0\.0\.1:\d+\/#\/[\w/]*$/m);
  expect(text).toMatch(/^Browser: Mozilla\/5\.0/m);
  expect(text).toMatch(/^Last errors of the API/m);
  for (const word of privateWords())
    expect(text.toLowerCase(), `the copy holds "${word}"`).not.toContain(
      word.toLowerCase()
    );
  return text;
}

const idOf = (page: Page) => page.url().split('/').at(-2)!;
const closeChecklist = (page: Page) =>
  page.getByRole('button', { name: 'Close the checklist' }).click();

// ---- the roles ----------------------------------------------------------------

describe.skipIf(!browser)('the QA page against the synthetic API', () => {
  it('a viewer reads the public stories, a place, a speaker and the map, and has nothing to change them', async () => {
    const { page, problems } = await person(PHONE);
    await signIn(
      page,
      app.extra.accounts.viewer.identifier,
      app.extra.accounts.viewer.password
    );
    expect(await page.locator('#community').textContent()).toBe(
      `${community} (public)`
    );
    await shows(page.locator('#nav a')).texts([
      'Stories',
      'Places',
      'Speakers',
      'Map',
    ]);

    // The first page has the public stories only, and no button to change anything.
    expect((await stories(page).allTextContents()).slice(0, 2)).toEqual([
      NEWEST[0],
      NEWEST[3],
    ]);
    await shows(page.locator('[data-story-id]')).count(20);
    await shows(page.getByRole('button', { name: /^(New|Edit|Delete)/ })).count(
      0
    );
    await shot(page, 'story-list-phone');

    // "More" brings the second page, and no story twice.
    await page.getByRole('button', { name: 'More' }).click();
    await shows(page.locator('[data-story-id]')).count(27);
    const all = await stories(page).allTextContents();
    expect(new Set(all).size).toBe(27);

    // Search, sort, and a filter the API offers this role.
    await search(page, 'river');
    await shows(page.locator('[data-story-id]')).count(1);
    expect(await stories(page).allTextContents()).toEqual([NEWEST[0]]);
    await search(page, '');
    await page.getByLabel('Sort').selectOption('title_asc');
    await shows(stories(page).first()).text('Filler story 1');
    await openFilters(page);
    await page.getByLabel('Topic').selectOption({ label: 'water' });
    await shows(stories(page)).texts([NEWEST[0]]);
    await page.getByLabel('Topic').selectOption('');
    // The API offers a viewer only what a viewer may read: one language.
    expect(
      await page.getByLabel('Language').locator('option').allTextContents()
    ).toEqual(['Any language', 'en']);
    await search(page, 'nothing of the sort');
    await shows(page.locator('main .status')).text('No story matches.');

    // A story: text, language, topic, places, speakers, a picture and its audio.
    await search(page, '');
    await page.getByLabel('Sort').selectOption('newest');
    await shows(stories(page).first()).text(NEWEST[0]);
    await page.getByRole('link', { name: NEWEST[0], exact: true }).click();
    await shows(page.locator('main h1')).text(NEWEST[0]);
    await shows(page.locator('main .badge')).texts([
      'Audience: Public',
      'Language: en',
      'Topic: water',
    ]);
    await shows(page.locator('main .text p')).text(
      'The text of How the river got its name.'
    );
    await shows(
      page.getByRole('link', { name: 'Riverbend', exact: true })
    ).visible();
    await shows(
      page.getByRole('link', { name: 'Maria of the river', exact: true })
    ).visible();
    // The place of the interview is a name without a link: a viewer may not
    // open it, and it is in no list of places (#494).
    await shows(interviewPlace(page)).text('Porch of the telling');
    await shows(interviewPlace(page).getByRole('link')).count(0);
    await loaded(page.locator('main figure img'));
    await plays(page.locator('main audio'));
    await shot(page, 'story-phone');

    // A speaker, with their stories; a place, with its stories and its spoken name.
    await page
      .getByRole('link', { name: 'Maria of the river', exact: true })
      .first()
      .click();
    await shows(page.locator('main h1')).text('Maria of the river');
    await shows(stories(page)).texts([NEWEST[0]]);
    await page.getByRole('link', { name: 'Places', exact: true }).click();
    // The API lists for a viewer only a place with a story the viewer may read.
    await shows(page.locator('[data-place-id] h2')).texts(['Riverbend']);
    await page.getByRole('link', { name: 'Riverbend', exact: true }).click();
    await shows(page.locator('main h1')).text('Riverbend');
    await plays(page.locator('main audio'));
    await shows(stories(page)).texts([NEWEST[0]]);

    // The map: a click on a place opens it.
    await page.getByRole('link', { name: 'Map', exact: true }).click();
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            Boolean((document.querySelector('#map') as MapBox).maplibre)
          ),
        { message: 'the map drew', timeout: 30_000 }
      )
      .toBe(true);
    await page.evaluate(
      () =>
        new Promise((done) =>
          (document.querySelector('#map') as MapBox).maplibre.once('idle', done)
        )
    );
    // Where Riverbend is on the screen: longitude first, as GeoJSON writes it.
    const where = await page.evaluate(() => {
      const map = (document.querySelector('#map') as MapBox).maplibre;
      const box = map.getContainer().getBoundingClientRect();
      const at = map.project([-58.15, 6.8]);
      return { x: box.left + at.x, y: box.top + at.y };
    });
    await page.mouse.click(where.x, where.y);
    await shows(page.locator('main h1')).text('Riverbend');

    // A story of a stricter audience is an error, asked for by number.
    for (const id of [app.extra.ids.members, app.extra.ids.editors]) {
      await page.goto(`${base}/#/stories/${id}`);
      await shows(page.locator('#error')).has('404');
    }
    // A page the role may not have makes no request.
    const asked: string[] = [];
    page.on('request', (request) =>
      asked.push(new URL(request.url()).pathname)
    );
    await page.goto(`${base}/#/users`);
    await shows(page.locator('main h1')).text('Not for this role');
    expect(asked.filter((path) => path.startsWith('/v2/'))).toEqual([]);

    // The checklist: its copy holds the role, the answers and the errors of the API, no title and no name.
    const text = await copied(page, 'viewer', 8);
    expect(text).toContain(`GET /v2/stories/${app.extra.ids.members} 404`);
    await shot(page, 'checklist-phone');
    // Clearing asks first (accepted here), then the answers are gone.
    await page.getByRole('button', { name: 'Clear the answers' }).click();
    await shows(
      page.locator('#checklist .task').first().getByLabel('Works')
    ).checked(false);
    await page.getByRole('button', { name: 'Close the checklist' }).click();
    // The answers are the only thing the page keeps.
    expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([
      'qa-prototype-checklist',
    ]);

    await signOut(page);
    expect(problems).toEqual([]);
  });

  it('a member also reads the stories for members, and has nothing to change', async () => {
    const { page, problems } = await person(PHONE);
    await signIn(
      page,
      app.extra.accounts.member.identifier,
      app.extra.accounts.member.password
    );
    await shows(page.locator('#nav a')).texts([
      'Stories',
      'Places',
      'Speakers',
      'Map',
    ]);
    expect((await stories(page).allTextContents()).slice(0, 3)).toEqual([
      NEWEST[0],
      NEWEST[1],
      NEWEST[3],
    ]);
    await shows(page.getByRole('button', { name: /^(New|Edit|Delete)/ })).count(
      0
    );
    // The filters of a member offer the language of the story for members.
    await openFilters(page);
    await page.getByLabel('Language').selectOption({ label: 'pt' });
    await shows(stories(page)).texts([NEWEST[1]]);
    await page.getByRole('link', { name: NEWEST[1], exact: true }).click();
    await shows(page.locator('main .badge').first()).text('Audience: Members');
    await page.goto(`${base}/#/stories/${app.extra.ids.editors}`);
    await shows(page.locator('#error')).has('404');
    const text = await copied(page, 'member', 8);
    expect(text).toContain(`GET /v2/stories/${app.extra.ids.editors} 404`);
    await closeChecklist(page);
    await signOut(page);
    expect(problems).toEqual([]);
  });

  it('an editor makes a place, a speaker and a story with a picture and an audio file, then edits and deletes them', async () => {
    const { page, problems } = await person(LAPTOP);
    await signIn(
      page,
      app.extra.accounts.editor.identifier,
      app.extra.accounts.editor.password
    );
    expect((await stories(page).allTextContents()).slice(0, 4)).toEqual(NEWEST);
    await shot(page, 'story-list-laptop');
    await page.getByRole('link', { name: NEWEST[0], exact: true }).click();
    await shows(page.locator('main h1')).text(NEWEST[0]);
    // An editor edits the place of the interview and gets to it (#494).
    await shows(interviewPlace(page).getByRole('link')).text(
      'Porch of the telling'
    );
    await loaded(page.locator('main figure img'));
    await shot(page, 'story-laptop');

    // A place with coordinates, then a change the API refuses. An editor's
    // list also holds the place of the interview.
    await page.getByRole('link', { name: 'Places', exact: true }).click();
    await shows(page.locator('[data-place-id] h2')).texts([
      'Riverbend',
      'Delta of the mist',
      'Unmapped spot',
      'Porch of the telling',
    ]);
    await page.getByRole('button', { name: 'New place' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Place of the test');
    await page.getByLabel('Latitude').fill('1.5');
    await page.getByLabel('Longitude').fill('2.5');
    await page.getByRole('button', { name: 'Create the place' }).click();
    await shows(page.locator('main h1')).text('Edit: Place of the test');
    const place = idOf(page);
    await page.getByLabel('Longitude').fill('');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await shows(page.locator('#error')).text(/^\d{3} — /);
    await page.getByLabel('Longitude').fill('2.5');
    await page.locator('#error').getByRole('button', { name: 'Close' }).click();
    await shows(page.locator('#error')).hidden();

    // The map has the new place at once, without loading the page again.
    await page.getByRole('link', { name: 'Map', exact: true }).click();
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const map = (
              document.querySelector('#map') as unknown as {
                maplibre?: {
                  getSource: (id: string) => unknown;
                  querySourceFeatures: (id: string) => { id: number }[];
                };
              } | null
            )?.maplibre;
            return map?.getSource('places')
              ? map.querySourceFeatures('places').map(({ id }) => String(id))
              : [];
          }),
        { timeout: 15_000 }
      )
      .toContain(place);

    // A speaker.
    await page.getByRole('link', { name: 'Speakers', exact: true }).click();
    await page.getByRole('button', { name: 'New speaker' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Speaker of the test');
    await page.getByRole('button', { name: 'Create the speaker' }).click();
    await shows(page.locator('main h1')).text('Edit: Speaker of the test');
    const speaker = idOf(page);
    await page
      .getByLabel('Speaker community', { exact: true })
      .fill('Upriver people');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await shows(page.locator('#notice')).text('Saved.');
    await page.goto(`${base}/#/speakers/${speaker}`);
    await shows(page.locator('main h1')).text('Speaker of the test');
    await shows(page.locator('main')).has('Upriver people');

    // A story for editors, with the place and the speaker found by a search.
    await page.getByRole('link', { name: 'Stories', exact: true }).click();
    await page.getByRole('button', { name: 'New story' }).click();
    await page.getByLabel('Title', { exact: true }).fill(MARK);
    await page.getByLabel('Who may see this story').selectOption('editors');
    const find = page.getByPlaceholder('Type a name and press Enter');
    await find.nth(0).fill('Place of the test');
    await find.nth(0).press('Enter');
    await page
      .locator('.picker')
      .nth(0)
      .getByRole('button', { name: 'Add' })
      .click();
    await find.nth(1).fill('Speaker of the test');
    await find.nth(1).press('Enter');
    await page
      .locator('.picker')
      .nth(1)
      .getByRole('button', { name: 'Add' })
      .click();
    await page.getByRole('button', { name: 'Create the story' }).click();
    await shows(page.locator('main h1')).text(`Edit: ${MARK}`);
    const story = idOf(page);

    // A picture and an audio file: POST /v2/media, then POST /v2/attachments.
    const upload = page.locator('#upload-story_media');
    const sent: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/v2/media')
        sent.push(request.url());
    });
    await upload.setInputFiles([
      {
        name: 'test-picture.png',
        mimeType: 'image/png',
        buffer: app.extra.media.picture,
      },
      {
        name: 'test-audio.wav',
        mimeType: 'audio/wav',
        buffer: app.extra.media.audio,
      },
    ]);
    await page.getByRole('button', { name: 'Upload' }).click();
    await shows(page.locator('.media-list li')).count(2);
    // A file the API refuses: the error shows, and nothing is attached.
    await upload.setInputFiles({
      name: `${MARK}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from('not a picture'),
    });
    await page.getByRole('button', { name: 'Upload' }).click();
    await shows(page.locator('#error')).text(/^\d{3} — /);
    await shows(page.locator('.media-list li')).count(2);
    await page.locator('#error').getByRole('button', { name: 'Close' }).click();
    // A file over 90 MB stays here.
    await page.evaluate(() => {
      const input = document.querySelector(
        '#upload-story_media'
      ) as HTMLInputElement;
      const files = new DataTransfer();
      files.items.add(
        new File([new Uint8Array(91 * 1024 * 1024)], 'too-big.mp4', {
          type: 'video/mp4',
        })
      );
      input.files = files.files;
    });
    await page.getByRole('button', { name: 'Upload' }).click();
    await shows(page.locator('.media .status')).has(
      'does not send files over 90 MB'
    );
    // Two uploads and the refused file: the big one never left.
    expect(sent).toHaveLength(3);

    // The title stays text; the picture loads; the audio plays.
    await page.goto(`${base}/#/stories/${story}`);
    await shows(page.locator('main h1')).text(MARK);
    await shows(page.locator('main .badge').first()).text('Audience: Editors');
    expect(
      await page.locator('main img[src="y"], main img[src="x"]').count()
    ).toBe(0);
    expect(
      await page.evaluate(() => (window as { __xss?: number }).__xss)
    ).toBeUndefined();
    await loaded(page.locator('main figure img'));
    await plays(page.locator('main audio'));

    // Edit, then remove a picture (after a question).
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page
      .getByLabel('Title', { exact: true })
      .fill('Story of the test, renamed');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await shows(page.locator('main h1')).text(
      'Edit: Story of the test, renamed'
    );
    await page
      .locator('.media-list li')
      .first()
      .getByRole('button', { name: 'Remove' })
      .click();
    await shows(page.locator('.media-list li')).count(1);

    // Delete the three (each after a question): back at the list, then 404.
    const gone = async (
      kind: 'stories' | 'places' | 'speakers',
      id: string,
      name: string
    ) => {
      await page.goto(`${base}/#/${kind}/${id}`);
      await page.getByRole('button', { name }).click();
      await shows(page.locator('main h1')).text(
        { stories: 'Stories', places: 'Places', speakers: 'Speakers' }[kind]
      );
      await page.goto(`${base}/#/${kind}/${id}`);
      await shows(page.locator('#error')).has('404');
    };
    await gone('stories', story, 'Delete story');
    await gone('places', place, 'Delete place');
    await gone('speakers', speaker, 'Delete speaker');

    // The copy holds the errors as method, path and status: the path without its query.
    const text = await copied(page, 'editor', 18);
    expect(text).toMatch(/^POST \/v2\/media \d{3}$/m);
    expect(text).toMatch(new RegExp(`^PATCH /v2/places/${place} 400$`, 'm'));
    await shot(page, 'checklist-laptop');
    await closeChecklist(page);
    await signOut(page);
    expect(problems).toEqual([]);
  });

  it('an admin with a V1 password passes the recovery-code gate, manages users and settings, and a user signs in with a code', async () => {
    const { page, problems } = await person(LAPTOP);
    // The old V1 password works: the API says bcrypt, then upgrades the account.
    await typePassword(page, app.admin.identifier, app.admin.password);
    await shows(page.locator('main h1'), 30_000).text('Recovery codes');
    await page.getByLabel('Your password').fill(app.admin.password);
    await page.getByRole('button', { name: 'Show my codes' }).click();
    const codes = page.locator('#dialog .codes li');
    await shows(codes).count(10);
    await page.getByRole('button', { name: 'Copy all codes' }).click();
    expect((await clipboard(page)).split('\n')).toEqual(
      await codes.allTextContents()
    );
    await page.getByRole('button', { name: 'I have copied them' }).click();
    await shows(page.locator('[data-story-id]').first()).visible();
    expect(await page.locator('#me').textContent()).not.toContain('false');
    await shows(page.locator('#nav a')).texts([
      'Stories',
      'Places',
      'Speakers',
      'Map',
      'Users',
      'Settings',
    ]);

    // Make a user: its one-time code shows once, with a copy button.
    await page.getByRole('link', { name: 'Users', exact: true }).click();
    await page.getByRole('button', { name: 'New user' }).click();
    const dialog = page.locator('#dialog');
    await dialog.getByLabel('Username').fill('made-by-test');
    await dialog.getByLabel('Role').selectOption('member');
    await dialog
      .getByRole('button', { name: 'Make the user and its one-time code' })
      .click();
    await shows(dialog.locator('.code')).visible();
    const firstCode = (await dialog.locator('.code').textContent())!.trim();
    await dialog.getByRole('button', { name: 'Copy the code' }).click();
    expect(await clipboard(page)).toBe(firstCode);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    const row = page
      .locator('[data-user-id]')
      .filter({ hasText: 'made-by-test' });
    await shows(row.locator('.badge')).texts(['Member']);

    // Another person (a private window) types the code.
    const other = await person(PHONE);
    const codeForm = async (code: string, password: string) => {
      await other.page.goto(`${base}/#/stories`);
      // The form of the code is behind a disclosure: open it when it is closed.
      const more = other.page.locator('details');
      if (!(await more.evaluate((node: HTMLDetailsElement) => node.open)))
        await more.locator('summary').click();
      await other.page
        .getByLabel('Sign-in name', { exact: true })
        .fill('made-by-test');
      await other.page.getByLabel('One-time code').fill(code);
      await other.page
        .getByLabel('New password', { exact: true })
        .fill(password);
      await other.page.getByLabel('New password, again').fill(password);
      await other.page
        .getByRole('button', { name: 'Sign in with the code' })
        .click();
    };

    // Disabled: the code does not sign the user in.
    await row.getByRole('button', { name: 'Disable' }).click();
    await shows(row.locator('.badge')).texts(['Member', 'Disabled']);
    await codeForm(firstCode, 'password of the made user 1');
    await shows(other.page.locator('#error')).text(/^\d{3} — /);
    await shows(other.page.locator('[data-story-id]')).count(0);

    // Enabled again, another role and a new code: the user signs in and sees what an editor sees.
    await row.getByRole('button', { name: 'Enable' }).click();
    await shows(row.locator('.badge')).texts(['Member']);
    await row.getByRole('combobox').selectOption('editor');
    await row.getByRole('button', { name: 'Save role' }).click();
    await shows(page.locator('#notice')).text('Role saved: editor.');
    await shows(row.locator('.badge')).texts(['Editor']);
    await row.getByRole('button', { name: 'New code' }).click();
    await shows(dialog.locator('.code')).visible();
    const newCode = (await dialog.locator('.code').textContent())!.trim();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await codeForm(newCode, 'password of the made user 1');
    await shows(other.page.locator('[data-story-id]').first()).visible();
    await shows(other.page.locator('#me')).has('editor');
    await shows(
      other.page.getByRole('button', { name: 'New story' })
    ).visible();

    // The user changes their own password and signs in with the new one.
    await other.page.getByRole('button', { name: 'Change password' }).click();
    const change = other.page.locator('#dialog');
    // A wrong current password: the error is inside the dialog, the session stays.
    await change.getByLabel('Current password').fill('not the password');
    await change
      .getByLabel('New password', { exact: true })
      .fill('password of the made user 2');
    await change
      .getByLabel('New password, again')
      .fill('password of the made user 2');
    await change.getByRole('button', { name: 'Save', exact: true }).click();
    await shows(change.locator('#error')).text(/^\d{3} — /);
    await change
      .getByLabel('Current password')
      .fill('password of the made user 1');
    await change
      .getByLabel('New password', { exact: true })
      .fill('password of the made user 2');
    await change
      .getByLabel('New password, again')
      .fill('password of the made user 2');
    await change.getByRole('button', { name: 'Save', exact: true }).click();
    await shows(other.page.locator('#notice')).text('Password changed.');
    await signOut(other.page);
    await signIn(other.page, 'made-by-test', 'password of the made user 2');
    expect(other.problems).toEqual([]);

    // The settings save (the visibility is not on the page), and the codes can be made again.
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await page.getByLabel('Description').fill('Changed by the test.');
    await page.getByRole('button', { name: 'Save the settings' }).click();
    await shows(page.locator('#notice')).text('Saved.');
    await shows(page.getByLabel('Description')).value('Changed by the test.');
    await page.getByRole('button', { name: 'Recovery codes' }).click();
    await shows(page.getByLabel('Your password')).visible();
    await signOut(page);

    // The V1 password became an Argon2id one: it still signs in, straight to the stories.
    await signIn(page, app.admin.identifier, app.admin.password);
    await copied(page, 'admin', 24);
    await closeChecklist(page);
    await signOut(page);
    expect(problems).toEqual([]);
  });
});
