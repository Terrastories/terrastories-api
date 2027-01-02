/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Shared repository contract, executed unchanged against SQLite and
 * PostgreSQL by scripts/test-db-backend.ts so both backends must satisfy the
 * same application-level behavior.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CreatePreviewManifestInput } from '../src/repositories/imports.repository.js';
import type { StoredNormalizedImportData } from '../src/shared/schemas/imports.js';

/**
 * Assert a timestamp read back from a repository is a real, usable Date:
 * `instanceof Date` alone also accepts `new Date(NaN)`.
 */
/** Describe a value for the failure message; never throws (Invalid Date has no ISO form). */
function describeNotDate(value: unknown): string {
  if (!(value instanceof Date)) return typeof value;
  return Number.isFinite(value.getTime())
    ? value.toISOString()
    : 'Invalid Date';
}

export function assertValidDate(value: unknown, label: string): void {
  assert.ok(
    value instanceof Date && Number.isFinite(value.getTime()),
    `${label} must be a Date with a finite time, got ${describeNotDate(value)}`
  );
}

export async function runRepositoryContract(database: unknown): Promise<void> {
  const { CommunityRepository } =
    await import('../src/repositories/community.repository.js');
  const { PlaceRepository } =
    await import('../src/repositories/place.repository.js');
  const { UserRepository } =
    await import('../src/repositories/user.repository.js');
  const { SpeakerRepository } =
    await import('../src/repositories/speaker.repository.js');
  const { FileRepository } =
    await import('../src/repositories/file.repository.js');
  const { StoryRepository } =
    await import('../src/repositories/story.repository.js');
  const { ThemesRepository } =
    await import('../src/repositories/themes.repository.js');

  const communities = new CommunityRepository(database as any);
  const places = new PlaceRepository(database as any);
  const users = new UserRepository(database as any);
  const speakers = new SpeakerRepository(database as any);
  const files = new FileRepository(database as any);
  const stories = new StoryRepository(database as any);
  const themes = new ThemesRepository(database as any);

  const community = await communities.create({
    name: 'Repository Contract Community',
    country: 'BR',
    beta: true,
  });
  assert.equal(community.country, 'BR');
  // Compatibility-only V1 field (not canonical per SPEC-V2 §6.1); asserted to keep the coexistence surface stable.
  assert.equal(community.beta, true);
  assertValidDate(community.createdAt, 'communities.create createdAt');

  await assert.rejects(
    communities.create({
      name: 'Duplicate Slug Community',
      slug: community.slug,
    }),
    /slug already exists/i
  );

  const first = await places.create({
    name: 'A Nearby Public',
    communityId: community.id,
    latitude: -1.4558,
    longitude: -48.4902,
    mediaUrls: ['https://example.test/nearby.jpg'],
    isRestricted: false,
  });
  const second = await places.create({
    name: 'B Nearby Restricted',
    communityId: community.id,
    latitude: -1.456,
    longitude: -48.4901,
    isRestricted: true,
  });
  await places.create({
    name: 'C Far Public',
    communityId: community.id,
    latitude: -3.119,
    longitude: -60.0217,
    isRestricted: false,
  });

  assert.deepEqual(first.mediaUrls, ['https://example.test/nearby.jpg']);
  assertValidDate(first.createdAt, 'places.create createdAt');

  const publicNear = await places.searchNear({
    communityId: community.id,
    latitude: -1.4558,
    longitude: -48.4902,
    radiusKm: 1,
    page: 1,
    limit: 20,
  });
  assert.deepEqual(
    publicNear.data.map((place) => place.id),
    [first.id]
  );

  const allNear = await places.searchNear({
    communityId: community.id,
    latitude: -1.4558,
    longitude: -48.4902,
    radiusKm: 1,
    page: 1,
    limit: 20,
    includeRestricted: true,
  });
  assert.deepEqual(
    new Set(allNear.data.map((place) => place.id)),
    new Set([first.id, second.id])
  );

  const bounded = await places.searchInBounds({
    communityId: community.id,
    north: -1.45,
    south: -1.46,
    east: -48.48,
    west: -48.5,
    page: 1,
    limit: 20,
    includeRestricted: true,
  });
  assert.deepEqual(
    new Set(bounded.data.map((place) => place.id)),
    new Set([first.id, second.id])
  );

  const ordered = await places.getByCommunity(community.id, {
    page: 1,
    limit: 20,
    includeRestricted: true,
    sortBy: 'name',
    sortOrder: 'asc',
  });
  assert.deepEqual(
    ordered.data.map((place) => place.name),
    ['A Nearby Public', 'B Nearby Restricted', 'C Far Public']
  );

  const firstPage = await places.getByCommunity(community.id, {
    page: 1,
    limit: 2,
    includeRestricted: true,
    sortBy: 'name',
    sortOrder: 'asc',
  });
  const secondPage = await places.getByCommunity(community.id, {
    page: 2,
    limit: 2,
    includeRestricted: true,
    sortBy: 'name',
    sortOrder: 'asc',
  });
  assert.equal(firstPage.total, 3);
  assert.equal(firstPage.pages, 2);
  assert.deepEqual(
    firstPage.data.map((place) => place.name),
    ['A Nearby Public', 'B Nearby Restricted']
  );
  assert.deepEqual(
    secondPage.data.map((place) => place.name),
    ['C Far Public']
  );

  const countryResults = await communities.search({
    country: 'BR',
    beta: true,
  });
  assert.ok(countryResults.some((row) => row.id === community.id));

  const datelineCommunity = await communities.create({
    name: 'Dateline Radius Community',
  });
  const datelineEast = await places.create({
    name: 'Dateline East',
    communityId: datelineCommunity.id,
    latitude: 0,
    longitude: 179.9,
  });
  const datelineWest = await places.create({
    name: 'Dateline West',
    communityId: datelineCommunity.id,
    latitude: 0,
    longitude: -179.9,
  });
  await places.create({
    name: 'Dateline Far',
    communityId: datelineCommunity.id,
    latitude: 0,
    longitude: 170,
  });
  const datelineResults = await places.searchNear({
    communityId: datelineCommunity.id,
    latitude: 0,
    longitude: 179.95,
    radiusKm: 30,
    page: 1,
    limit: 10,
    includeRestricted: true,
  });
  assert.deepEqual(
    new Set(datelineResults.data.map((place) => place.id)),
    new Set([datelineEast.id, datelineWest.id])
  );

  const polarCommunity = await communities.create({
    name: 'Polar Radius Community',
  });
  const polarNear = await places.create({
    name: 'Polar Near',
    communityId: polarCommunity.id,
    latitude: 89.9,
    longitude: 120,
  });
  await places.create({
    name: 'Polar Far',
    communityId: polarCommunity.id,
    latitude: 88,
    longitude: 0,
  });
  const polarResults = await places.searchNear({
    communityId: polarCommunity.id,
    latitude: 89.9,
    longitude: 0,
    radiusKm: 30,
    page: 1,
    limit: 10,
    includeRestricted: true,
  });
  assert.deepEqual(
    polarResults.data.map((place) => place.id),
    [polarNear.id]
  );

  // S1: ASCII case folding must behave identically on both backends, so
  // lowercase and uppercase search terms both find mixed-case data.
  const riverCommunity = await communities.create({
    name: 'River People Community',
  });
  for (const query of ['river', 'RIVER']) {
    const riverResults = await communities.search({ query });
    assert.ok(
      riverResults.some((row) => row.id === riverCommunity.id),
      `communities.search({ query: '${query}' }) must find River People Community`
    );
  }

  const ana = await users.create({
    email: 'a.silva@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Ana',
    lastName: 'Silva',
    communityId: riverCommunity.id,
  });
  assertValidDate(ana.createdAt, 'users.create createdAt');
  // System administration must never expose or mutate community accounts.
  const systemAccount = await users.create({
    email: 'system-isolation@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'System',
    lastName: 'Boundary',
    role: 'super_admin',
    communityId: community.id, // Legacy physical schema still requires this field.
  });
  assert.equal((await users.findByIdAsSuperAdmin(ana.id))?.id, ana.id);
  assert.equal(await users.findByIdWithCommunityName(ana.id), null);
  // Internal snapshots remain available to main’s authorized CAS/lifecycle path;
  // the read projection above still hides community accounts.
  assert.equal(
    (await users.findByIdAsSuperAdmin(systemAccount.id))?.id,
    systemAccount.id
  );
  assert.equal(
    (await users.findByIdWithCommunityName(systemAccount.id))?.id,
    systemAccount.id
  );
  const systemPage = await users.searchUsers({
    role: 'super_admin',
    limit: 1,
    offset: 0,
  });
  const systemCount = await users.countUsers({ role: 'super_admin' });
  assert.ok(systemPage.every((user) => user.role === 'super_admin'));
  assert.ok(systemCount >= 1);
  const unchangedCommunityUser = await users.findById(
    ana.id,
    riverCommunity.id
  );
  assert.equal(unchangedCommunityUser?.isActive, true);

  for (const search of ['ana', 'ANA']) {
    const anaResults = await users.findByCommunity(riverCommunity.id, {
      search,
    });
    assert.ok(
      anaResults.data.some((row) => row.id === ana.id),
      `users.findByCommunity({ search: '${search}' }) must find Ana by first name`
    );
  }

  const riverSpeaker = await speakers.create({
    name: 'River Guide Tui',
    communityId: riverCommunity.id,
  });
  for (const query of ['river', 'RIVER']) {
    const speakerResults = await speakers.searchByName(
      riverCommunity.id,
      query,
      { page: 1, limit: 10 }
    );
    assert.equal(speakerResults.total, 1);
    assert.ok(
      speakerResults.data.some((row) => row.id === riverSpeaker.id),
      `speakers.searchByName('${query}') must find River Guide Tui`
    );
  }

  // File rows are plain database records here, so the search contract can be
  // exercised without real file storage.
  const riverFile = await files.create({
    filename: 'River-Ceremony.mp3',
    originalName: 'River Ceremony.MP3',
    path: 'contract/river-ceremony.mp3',
    url: 'https://example.test/river-ceremony.mp3',
    mimeType: 'audio/mpeg',
    size: 2048,
    communityId: riverCommunity.id,
    uploadedBy: ana.id,
  });
  for (const search of ['river', 'RIVER', 'ceremony', 'CEREMONY']) {
    const fileResults = await files.findByCommunity(riverCommunity.id, {
      search,
    });
    assert.ok(
      fileResults.data.some((row) => row.id === riverFile.id),
      `files.findByCommunity({ search: '${search}' }) must find the river file by filename/originalName`
    );
  }

  // S26: name ordering is case-insensitive (lower()) and collation-independent
  // byte order on both backends, not the server locale's alphabetical order.
  // Folding is ASCII-only on both, so accented letters compare by code point
  // after the ASCII letters: `Álamo` (Á = 193) before `ábaco` (á = 225).
  const orderingCommunity = await communities.create({
    name: 'Byte Order Community',
  });
  for (const name of ['cherry', 'Banana', 'Álamo', 'apple', 'Zebra', 'ábaco']) {
    await places.create({
      name,
      communityId: orderingCommunity.id,
      latitude: 0,
      longitude: 0,
    });
  }
  const nameOrderAsc = await places.getByCommunity(orderingCommunity.id, {
    page: 1,
    limit: 20,
    includeRestricted: true,
    sortBy: 'name',
    sortOrder: 'asc',
  });
  assert.deepEqual(
    nameOrderAsc.data.map((place) => place.name),
    ['apple', 'Banana', 'cherry', 'Zebra', 'Álamo', 'ábaco']
  );
  const nameOrderDesc = await places.getByCommunity(orderingCommunity.id, {
    page: 1,
    limit: 20,
    includeRestricted: true,
    sortBy: 'name',
    sortOrder: 'desc',
  });
  assert.deepEqual(
    nameOrderDesc.data.map((place) => place.name),
    ['ábaco', 'Álamo', 'Zebra', 'cherry', 'Banana', 'apple']
  );

  // Equal names must fall back to ascending id so pages stay deterministic.
  const twinCommunity = await communities.create({
    name: 'Twin Order Community',
  });
  const twinFirst = await places.create({
    name: 'Twin',
    communityId: twinCommunity.id,
    latitude: 1,
    longitude: 1,
  });
  const twinSecond = await places.create({
    name: 'Twin',
    communityId: twinCommunity.id,
    latitude: 2,
    longitude: 2,
  });
  const twinAsc = await places.getByCommunity(twinCommunity.id, {
    page: 1,
    limit: 20,
    includeRestricted: true,
    sortBy: 'name',
    sortOrder: 'asc',
  });
  assert.deepEqual(
    twinAsc.data.map((place) => place.id),
    [twinFirst.id, twinSecond.id]
  );

  // S3: coordinates must round-trip exactly through every read path; SQLite
  // REAL and PostgreSQL double precision are both 64-bit IEEE 754.
  const precisionCommunity = await communities.create({
    name: 'Coordinate Precision Community',
  });
  await places.create({
    name: 'Precision Point',
    communityId: precisionCommunity.id,
    latitude: 45.123456,
    longitude: -123.456789,
  });
  const precisionListed = await places.getByCommunity(precisionCommunity.id, {
    page: 1,
    limit: 10,
    includeRestricted: true,
    sortBy: 'name',
    sortOrder: 'asc',
  });
  assert.equal(precisionListed.data.length, 1);
  assert.equal(precisionListed.data[0].latitude, 45.123456);
  assert.equal(precisionListed.data[0].longitude, -123.456789);
  assertValidDate(
    precisionListed.data[0].createdAt,
    'places.getByCommunity createdAt'
  );
  const precisionById = await places.getById(precisionListed.data[0].id);
  if (!precisionById) {
    throw new Error('places.getById must return the precision place');
  }
  assert.equal(precisionById.latitude, 45.123456);
  assert.equal(precisionById.longitude, -123.456789);

  // --- StoryRepository -------------------------------------------------

  const storyCommunity = await communities.create({
    name: 'Story Contract Community',
  });
  const storyAuthor = await users.create({
    email: 'story.contract@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Story',
    lastName: 'Author',
    communityId: storyCommunity.id,
  });
  const storyPlaceAlpha = await places.create({
    name: 'Story Place Alpha',
    communityId: storyCommunity.id,
    latitude: -1.4,
    longitude: -48.4,
  });
  const storyPlaceBeta = await places.create({
    name: 'Story Place Beta',
    communityId: storyCommunity.id,
    latitude: -1.5,
    longitude: -48.5,
  });
  const storySpeaker = await speakers.create({
    name: 'Story Speaker Mana',
    communityId: storyCommunity.id,
  });

  // placeIds deliberately reverse the creation order so the read-back proves
  // associations follow the given array order (sortOrder), not place id order.
  const riverStory = await stories.create({
    title: 'River Song Story',
    description: 'A story about the great river',
    slug: 'river-song-story',
    communityId: storyCommunity.id,
    createdBy: storyAuthor.id,
    mediaUrls: [
      'https://example.test/river-song.mp3',
      'https://example.test/river-song.jpg',
    ],
    language: 'pt',
    tags: ['Water'],
    placeIds: [storyPlaceBeta.id, storyPlaceAlpha.id],
    speakerIds: [storySpeaker.id],
  });
  const mountainStory = await stories.create({
    title: 'Mountain Tale',
    description: 'A tale of high peaks',
    slug: 'mountain-tale',
    communityId: storyCommunity.id,
    createdBy: storyAuthor.id,
    tags: ['Land'],
  });
  const forestStory = await stories.create({
    title: 'Forest Chant',
    description: 'A chant under the trees',
    slug: 'forest-chant',
    communityId: storyCommunity.id,
    createdBy: storyAuthor.id,
    tags: ['Water', 'Sacred'],
  });

  // S26 (V2 read path): PublicContentRepository story ordering must be
  // case-insensitive byte order on both backends, exercised through the real
  // query, not the helper. ASCII-only folding keeps accented letters in code
  // point order after the ASCII letters (`Álamo` before `ábaco`).
  const { PublicContentRepository } =
    await import('../src/repositories/public-content.repository.js');
  const { tablesFor: orderTablesFor } = await import('../src/db/dialect.js');
  const orderTables: any = orderTablesFor(database as any);
  const publicOrderSlug = 'public-title-order';
  const [publicOrderCommunity] = await (database as any)
    .insert(orderTables.communities)
    .values({
      name: 'Public Title Order',
      slug: publicOrderSlug,
      locale: 'en',
      publicStories: true,
      isActive: true,
    })
    .returning();
  for (const title of [
    'cherry',
    'Banana',
    'Álamo',
    'apple',
    'Zebra',
    'ábaco',
  ]) {
    await (database as any).insert(orderTables.stories).values({
      title,
      slug: `order-${title.toLowerCase()}`,
      communityId: publicOrderCommunity.id,
      createdBy: storyAuthor.id,
      privacyLevel: 'public',
      isRestricted: false,
      language: 'en',
    });
  }
  const publicStories = new PublicContentRepository(database as any);
  for (const [sort, expected] of [
    ['title_asc', ['apple', 'Banana', 'cherry', 'Zebra', 'Álamo', 'ábaco']],
    ['title_desc', ['ábaco', 'Álamo', 'Zebra', 'cherry', 'Banana', 'apple']],
  ] as const) {
    const page = await publicStories.listStories(publicOrderSlug, {
      sort,
      limit: 20,
      offset: 0,
    });
    assert.deepEqual(
      page?.stories.map((story: any) => story.title),
      expected,
      `public stories ${sort} must be case-insensitive byte order`
    );
  }

  // #494 (V2 read path): the place where an interview was held is not a place
  // the story is about. Only a story_places edge associates a place with a
  // story, so an interview place is in no list, filter, map or place read
  // unless a story the caller can read has it as a story place; own-community
  // editors and admins keep the place because they edit it, but it is on no
  // map for them either. The same assertions run on both backends.
  const { PublicCommunitiesRepository } =
    await import('../src/repositories/public-communities.repository.js');
  const interviewSlug = 'public-interview-place';
  const [interviewCommunity] = await (database as any)
    .insert(orderTables.communities)
    .values({
      name: 'Public Interview Place',
      slug: interviewSlug,
      locale: 'en',
      publicStories: true,
      isActive: true,
    })
    .returning();
  const interviewCommunityId = interviewCommunity.id as number;
  const [interviewOnly, storyOnly, interviewAndStory, restrictedInterview] =
    await (database as any)
      .insert(orderTables.places)
      .values([
        {
          name: 'Interview Only',
          communityId: interviewCommunityId,
          latitude: -1.1,
          longitude: -47.1,
          isRestricted: false,
        },
        {
          name: 'Story Only',
          communityId: interviewCommunityId,
          latitude: -1.2,
          longitude: -47.2,
          isRestricted: false,
        },
        {
          name: 'Interview And Story',
          communityId: interviewCommunityId,
          latitude: -1.3,
          longitude: -47.3,
          isRestricted: false,
        },
        {
          name: 'Restricted Interview',
          communityId: interviewCommunityId,
          latitude: -1.4,
          longitude: -47.4,
          isRestricted: true,
        },
      ])
      .returning();
  const publicStory = (title: string, extra: Record<string, unknown>) => ({
    title,
    slug: title.toLowerCase().replace(/\s+/g, '-'),
    communityId: interviewCommunityId,
    createdBy: storyAuthor.id,
    privacyLevel: 'public',
    isRestricted: false,
    language: 'en',
    ...extra,
  });
  const [
    atInterviewOnly,
    atInterviewAndStory,
    aboutInterviewAndStory,
    atRestricted,
  ] = await (database as any)
    .insert(orderTables.stories)
    .values([
      publicStory('Interview At Interview Only', {
        interviewLocationId: interviewOnly.id,
      }),
      publicStory('Interview At Interview And Story', {
        interviewLocationId: interviewAndStory.id,
      }),
      publicStory('About Interview And Story', {}),
      publicStory('Interview At Restricted Interview', {
        interviewLocationId: restrictedInterview.id,
      }),
    ])
    .returning();
  await (database as any).insert(orderTables.storyPlaces).values([
    {
      communityId: interviewCommunityId,
      storyId: atInterviewOnly.id,
      placeId: storyOnly.id,
    },
    {
      communityId: interviewCommunityId,
      storyId: aboutInterviewAndStory.id,
      placeId: interviewAndStory.id,
    },
  ]);
  const interviewCommunityRow =
    await publicStories.explore.publicCommunityBySlug(interviewSlug);
  assert.ok(
    interviewCommunityRow,
    'the interview-place community must be a public community'
  );
  const publicCommunities = new PublicCommunitiesRepository(database as any);
  const paging = { limit: 20, offset: 0 };
  const newest = { ...paging, sort: 'newest' as const };
  const idOrder = [interviewOnly.id, storyOnly.id, interviewAndStory.id];
  for (const [viewer, edits] of [
    ['anonymous-public', false],
    ['own-viewer', false],
    ['own-member', false],
    ['own-editor', true],
    ['own-admin', true],
  ] as const) {
    const label = `interview place, ${viewer}`;
    const places = await publicStories.listPlacesInCommunity(
      interviewCommunityRow,
      paging,
      viewer
    );
    assert.deepEqual(
      places.places.map((place: any) => place.id),
      edits ? idOrder : [storyOnly.id, interviewAndStory.id],
      `${label}: only an editor or an admin has the interview place in the list`
    );
    assert.equal(
      places.total,
      edits ? 3 : 2,
      `${label}: the place count follows the list`
    );
    // An editor or an admin opens the place because they edit it.
    assert.equal(
      (
        await publicStories.getPlaceByIdInCommunity(
          interviewCommunityRow,
          interviewOnly.id,
          viewer
        )
      )?.place.id ?? null,
      edits ? interviewOnly.id : null,
      `${label}: the interview place opens by id for an editor or an admin only`
    );
    const byPlace = await publicStories.listStoriesInCommunity(
      interviewCommunityRow,
      { ...newest, place: [interviewOnly.id] },
      viewer
    );
    assert.equal(
      byPlace.total,
      0,
      `${label}: a story's interview place selects no story`
    );
    const mapped = await publicCommunities.publicPlacesOfCommunityStories(
      interviewCommunityId,
      viewer
    );
    assert.deepEqual(
      mapped.map((place: any) => place.id),
      [storyOnly.id, interviewAndStory.id],
      `${label}: the interview place is on no map`
    );
    const stories = await publicStories.listStoriesInCommunity(
      interviewCommunityRow,
      newest,
      viewer
    );
    assert.deepEqual(
      stories.points.map((place: any) => place.id),
      [storyOnly.id, interviewAndStory.id],
      `${label}: the story list maps story places only`
    );
    for (const [story, place, everybody] of [
      [atInterviewOnly, interviewOnly, false],
      [atInterviewAndStory, interviewAndStory, true],
    ] as const) {
      // Everybody may open a place that a public story has as a story place.
      const opens = edits || everybody;
      const detail = await publicStories.getStoryByIdInCommunity(
        interviewCommunityRow,
        story.id,
        viewer
      );
      // The list and the detail answer alike; the map is keyed by place id.
      for (const location of [
        detail?.interviewLocation,
        stories.interviewLocationsById.get(place.id),
      ]) {
        assert.equal(
          location?.name,
          place.name,
          `${label}: the story names its interview place`
        );
        assert.equal(
          location?.place?.id ?? null,
          opens ? place.id : null,
          `${label}: the record comes only with a place the caller may open`
        );
      }
      assert.deepEqual(
        detail?.points.map((place: any) => place.id),
        story === atInterviewOnly ? [storyOnly.id] : [],
        `${label}: a story maps its story places and not its interview place`
      );
    }
    const restrictedDetail = await publicStories.getStoryByIdInCommunity(
      interviewCommunityRow,
      atRestricted.id,
      viewer
    );
    for (const location of [
      stories.interviewLocationsById.get(restrictedInterview.id),
      restrictedDetail?.interviewLocation,
    ]) {
      assert.equal(
        location ?? null,
        null,
        `${label}: a restricted interview place stays hidden, its name too`
      );
    }
    assert.deepEqual(
      (await publicCommunities.filterPlaces(interviewCommunityId, viewer)).map(
        (place: any) => place.id
      ),
      edits ? idOrder : [storyOnly.id, interviewAndStory.id],
      `${label}: the filter options follow the list`
    );
  }
  // SPEC-V2 A.4: withdrawal through the V2 repositories. Racing withdrawals
  // record one change, and the withdrawn speaker's photo leaves the public
  // reads even when the story itself also owns the file.
  const { CommunityWritesRepository } =
    await import('../src/repositories/community-writes.repository.js');
  const { eq: consentEq } = await import('drizzle-orm');
  const [consentSpeaker] = await (database as any)
    .insert(orderTables.speakers)
    .values({
      name: 'Consent Speaker',
      communityId: publicOrderCommunity.id,
      isActive: true,
    })
    .returning();
  const [consentStory] = await (database as any)
    .insert(orderTables.stories)
    .values({
      title: 'Consent Story',
      slug: 'consent-story',
      communityId: publicOrderCommunity.id,
      createdBy: storyAuthor.id,
      interviewerId: consentSpeaker.id,
      privacyLevel: 'public',
      isRestricted: false,
      language: 'en',
    })
    .returning();
  const consentPhotoId = crypto.randomUUID();
  await (database as any).insert(orderTables.files).values({
    id: consentPhotoId,
    filename: consentPhotoId,
    originalName: 'consent.png',
    path: `communities/${publicOrderCommunity.id}/media/${consentPhotoId}`,
    url: `/v2/media/${consentPhotoId}`,
    mimeType: 'image/png',
    size: 3,
    communityId: publicOrderCommunity.id,
    uploadedBy: null,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  for (const [ownerType, ownerId, role] of [
    ['speaker', consentSpeaker.id, 'speaker_photo'],
    ['story', consentStory.id, 'story_media'],
  ] as const) {
    await (database as any).insert(orderTables.attachments).values({
      communityId: publicOrderCommunity.id,
      fileId: consentPhotoId,
      ownerType,
      ownerId,
      role,
      ordinal: 0,
      createdAt: new Date(),
    });
  }
  const consentWrites = new CommunityWritesRepository(database as any);
  const setConsent = (status: 'active' | 'inactive', communityId: number) =>
    consentWrites.updateSpeaker(
      communityId,
      storyAuthor.id,
      consentSpeaker.id,
      { status }
    );
  const assertConsentReads = async (visible: boolean) => {
    const story = await publicStories.getStoryById(
      publicOrderSlug,
      consentStory.id
    );
    assert.ok(story, 'the story stays readable whatever the speaker status');
    assert.equal(
      story.interviewer?.id,
      visible ? consentSpeaker.id : undefined
    );
    assert.equal(story.attachments.length, visible ? 1 : 0);
    const listed = await publicStories.listSpeakers(publicOrderSlug, {
      limit: 20,
      offset: 0,
    });
    assert.equal(listed?.total, visible ? 1 : 0);
    const photo = await publicStories.getAuthorizedPublicMediaFile(
      publicOrderSlug,
      consentPhotoId
    );
    assert.equal(photo?.id, visible ? consentPhotoId : undefined);
  };
  await assertConsentReads(true);
  assert.equal(
    await setConsent('inactive', publicOrderCommunity.id + 100_000),
    false,
    'another community must not withdraw the speaker'
  );
  await assertConsentReads(true);
  assert.deepEqual(
    await Promise.all(
      Array.from({ length: 4 }, () =>
        setConsent('inactive', publicOrderCommunity.id)
      )
    ),
    [true, true, true, true]
  );
  await assertConsentReads(false);
  assert.equal(await setConsent('active', publicOrderCommunity.id), true);
  await assertConsentReads(true);
  const consentAudits = await (database as any)
    .select()
    .from(orderTables.auditEntries)
    .where(
      consentEq(orderTables.auditEntries.communityId, publicOrderCommunity.id)
    );
  assert.deepEqual(
    consentAudits
      .sort((a: any, b: any) => a.id - b.id)
      .map((row: any) => [row.action, row.outcome, row.resourceIds]),
    [
      ['speaker.status.inactive', 'success', [consentSpeaker.id]],
      ['speaker.status.active', 'success', [consentSpeaker.id]],
    ],
    'racing withdrawals must record exactly one change'
  );

  const readStory = await stories.findByIdWithRelations(riverStory.id);
  if (!readStory) {
    throw new Error(
      'stories.findByIdWithRelations must return the river story'
    );
  }
  assert.equal(readStory.title, 'River Song Story');
  assert.equal(readStory.description, 'A story about the great river');
  assert.equal(readStory.slug, 'river-song-story');
  assert.equal(readStory.communityId, storyCommunity.id);
  assert.equal(readStory.createdBy, storyAuthor.id);
  assert.deepEqual(readStory.mediaUrls, [
    'https://example.test/river-song.mp3',
    'https://example.test/river-song.jpg',
  ]);
  assert.equal(readStory.language, 'pt');
  assert.deepEqual(readStory.tags, ['Water']);
  assert.deepEqual(
    readStory.places.map((place) => place.id),
    [storyPlaceBeta.id, storyPlaceAlpha.id]
  );
  assert.deepEqual(
    readStory.speakers.map((speaker) => speaker.id),
    [storySpeaker.id]
  );
  assertValidDate(readStory.createdAt, 'stories.create createdAt');

  // Case-insensitive title search must behave identically on both backends.
  for (const search of ['river', 'RIVER']) {
    const found = await stories.findMany(
      { communityId: storyCommunity.id, search },
      { page: 1, limit: 10 }
    );
    assert.equal(found.total, 1);
    assert.deepEqual(
      found.data.map((story) => story.id),
      [riverStory.id],
      `stories.findMany({ search: '${search}' }) must find only the river story`
    );
  }

  // Tag filter matches stories whose tags array contains the exact element.
  const waterTagged = await stories.findMany(
    { communityId: storyCommunity.id, tags: ['Water'] },
    { page: 1, limit: 10 }
  );
  assert.equal(waterTagged.total, 2);
  assert.deepEqual(
    new Set(waterTagged.data.map((story) => story.id)),
    new Set([riverStory.id, forestStory.id])
  );

  // The create API does not accept timestamps, but ordering is still
  // deterministic: createdAt never decreases across the three inserts and
  // findMany sorts by createdAt desc with an id-desc tiebreak, so the pages
  // are exactly newest-first no matter whether timestamps collide.
  const storyPageOne = await stories.findMany(
    { communityId: storyCommunity.id },
    { page: 1, limit: 2 }
  );
  const storyPageTwo = await stories.findMany(
    { communityId: storyCommunity.id },
    { page: 2, limit: 2 }
  );
  assert.equal(storyPageOne.total, 3);
  assert.equal(storyPageOne.totalPages, 2);
  assert.deepEqual(
    storyPageOne.data.map((story) => story.id),
    [forestStory.id, mountainStory.id]
  );
  assert.deepEqual(
    storyPageTwo.data.map((story) => story.id),
    [riverStory.id]
  );

  const updatedStory = await stories.update(riverStory.id, {
    title: 'River Song Story Amended',
    tags: ['Water', 'Flood'],
  });
  if (!updatedStory) {
    throw new Error('stories.update must return the amended story');
  }
  assert.equal(updatedStory.title, 'River Song Story Amended');
  assert.deepEqual(updatedStory.tags, ['Water', 'Flood']);
  assertValidDate(updatedStory.updatedAt, 'stories.update updatedAt');
  assert.ok(
    updatedStory.updatedAt.getTime() >= updatedStory.createdAt.getTime(),
    'stories.update updatedAt must not be older than createdAt'
  );
  const rereadStory = await stories.findById(riverStory.id);
  if (!rereadStory) {
    throw new Error('stories.findById must return the amended story');
  }
  assert.equal(rereadStory.title, 'River Song Story Amended');
  assert.deepEqual(rereadStory.tags, ['Water', 'Flood']);

  assert.equal(await stories.delete(mountainStory.id), true);
  assert.equal(await stories.findById(mountainStory.id), null);

  // Story-derived projections must not widen a restricted place's audience
  // (SPEC-V2 §6.4), and a withdrawn interviewer must carry isActive = false
  // so callers can withhold it.
  const restrictedInterviewPlace = await places.create({
    name: 'Restricted Interview Place',
    communityId: storyCommunity.id,
    latitude: -1.6,
    longitude: -48.6,
    isRestricted: true,
  });
  const withdrawnInterviewer = await speakers.create({
    name: 'Withdrawn Interviewer',
    communityId: storyCommunity.id,
    isActive: false,
  });
  const restrictedInterviewStory = await stories.create({
    title: 'Restricted Interview Story',
    slug: 'restricted-interview-story',
    communityId: storyCommunity.id,
    createdBy: storyAuthor.id,
    interviewLocationId: restrictedInterviewPlace.id,
    interviewerId: withdrawnInterviewer.id,
  });
  const restrictedInterviewRead = await stories.findByIdWithRelations(
    restrictedInterviewStory.id
  );
  assert.ok(restrictedInterviewRead, 'restricted-interview story must load');
  assert.equal(
    restrictedInterviewRead.interviewLocation,
    null,
    'a restricted interview location must not be hydrated into a story'
  );
  assert.equal(
    restrictedInterviewRead.interviewer?.id,
    withdrawnInterviewer.id
  );
  assert.equal(
    restrictedInterviewRead.interviewer?.isActive,
    false,
    'a withdrawn interviewer must carry isActive = false'
  );

  const openInterviewStory = await stories.create({
    title: 'Open Interview Story',
    slug: 'open-interview-story',
    communityId: storyCommunity.id,
    createdBy: storyAuthor.id,
    interviewLocationId: storyPlaceAlpha.id,
    interviewerId: storySpeaker.id,
  });
  const openInterviewRead = await stories.findByIdWithRelations(
    openInterviewStory.id
  );
  assert.equal(openInterviewRead?.interviewLocation?.id, storyPlaceAlpha.id);
  assert.equal(openInterviewRead?.interviewLocation?.latitude, -1.4);
  assert.equal(openInterviewRead?.interviewer?.id, storySpeaker.id);
  assert.equal(openInterviewRead?.interviewer?.isActive, true);

  // SPEC-V2 §6.4: a restricted place must never appear in story.places, in
  // the single read and the findMany bulk loader alike.
  const restrictedPlaceStory = await stories.create({
    title: 'Restricted Place Story',
    slug: 'restricted-place-story',
    communityId: storyCommunity.id,
    createdBy: storyAuthor.id,
    placeIds: [restrictedInterviewPlace.id, storyPlaceAlpha.id],
  });
  const restrictedPlaceRead = await stories.findByIdWithRelations(
    restrictedPlaceStory.id
  );
  if (!restrictedPlaceRead) {
    throw new Error('restricted-place story must load');
  }
  assert.deepEqual(
    restrictedPlaceRead.places.map((place) => place.id),
    [storyPlaceAlpha.id],
    'findByIdWithRelations must not return a restricted place (SPEC-V2 6.4)'
  );
  const restrictedPlaceListed = await stories.findMany(
    { communityId: storyCommunity.id, search: 'Restricted Place Story' },
    { page: 1, limit: 10 }
  );
  const restrictedPlaceRow = restrictedPlaceListed.data.find(
    (story) => story.id === restrictedPlaceStory.id
  );
  if (!restrictedPlaceRow) {
    throw new Error(
      'stories.findMany must return the restricted-place story row'
    );
  }
  assert.deepEqual(
    restrictedPlaceRow.places.map((place) => place.id),
    [storyPlaceAlpha.id],
    'findMany rows must not return a restricted place (SPEC-V2 6.4)'
  );
  assert.ok(
    restrictedPlaceRow.places.every((place) => place.isRestricted === false),
    'findMany row places must all carry isRestricted = false (SPEC-V2 6.4)'
  );

  // --- ThemesRepository ------------------------------------------------

  const themeCommunity = await communities.create({
    name: 'Theme Contract Community',
  });
  const riverTheme = await themes.create({
    name: 'River Theme',
    description: 'Map theme for the river basin',
    active: true,
    centerLat: 45.123456,
    centerLong: -123.456789,
    swBoundaryLat: 44.111111,
    swBoundaryLong: -124.222222,
    neBoundaryLat: 46.333333,
    neBoundaryLong: -122.444444,
    communityId: themeCommunity.id,
  });
  const sleepyRiverTheme = await themes.create({
    name: 'Sleepy River Theme',
    active: false,
    communityId: themeCommunity.id,
  });
  const mountainTheme = await themes.create({
    name: 'Mountain Theme',
    description: 'High peaks basemap',
    active: true,
    communityId: themeCommunity.id,
  });

  const readTheme = await themes.findById(riverTheme.id);
  if (!readTheme) {
    throw new Error('themes.findById must return the river theme');
  }
  assert.equal(readTheme.name, 'River Theme');
  assert.equal(readTheme.description, 'Map theme for the river basin');
  assert.equal(readTheme.active, true);
  const expectedCoordinates: Array<[string, number]> = [
    ['centerLat', 45.123456],
    ['centerLong', -123.456789],
    ['swBoundaryLat', 44.111111],
    ['swBoundaryLong', -124.222222],
    ['neBoundaryLat', 46.333333],
    ['neBoundaryLong', -122.444444],
  ];
  for (const [field, written] of expectedCoordinates) {
    const coordinate = (readTheme as any)[field];
    assert.equal(
      typeof coordinate,
      'number',
      `themes.create ${field} must read back as a number, got ${typeof coordinate}`
    );
    assert.equal(
      coordinate,
      written,
      `themes.create ${field} must round-trip exactly`
    );
  }

  // Case-insensitive search must behave identically on both backends. The
  // community also holds the inactive 'Sleepy River Theme' used by the count
  // case below, so 'river' correctly matches two names; both spellings must
  // at least find the active 'River Theme'.
  for (const query of ['river', 'RIVER']) {
    const byName = await themes.searchByName(themeCommunity.id, query);
    assert.deepEqual(
      new Set(byName.map((theme) => theme.id)),
      new Set([riverTheme.id, sleepyRiverTheme.id]),
      `themes.searchByName('${query}') must find both river-named themes`
    );
    const paged = await themes.searchThemes(themeCommunity.id, {
      query,
      page: 1,
      limit: 10,
    });
    assert.equal(paged.total, 2);
    assert.deepEqual(
      new Set(paged.data.map((theme) => theme.id)),
      new Set([riverTheme.id, sleepyRiverTheme.id]),
      `themes.searchThemes('${query}') must find both river-named themes`
    );
  }

  assert.equal(await themes.countByCommunityId(themeCommunity.id), 3);
  assert.equal(
    await themes.countByCommunityId(themeCommunity.id, {
      activeOnly: true,
      searchTerm: 'river',
    }),
    1
  );

  const renamedTheme = await themes.update(riverTheme.id, {
    name: 'River Theme Renamed',
  });
  if (!renamedTheme) {
    throw new Error('themes.update must return the renamed theme');
  }
  assert.equal(renamedTheme.name, 'River Theme Renamed');
  const rereadTheme = await themes.findById(riverTheme.id);
  assert.equal(rereadTheme?.name, 'River Theme Renamed');
  assertValidDate(renamedTheme.updatedAt, 'themes.update updatedAt');

  // Name ordering is case-insensitive, collation-independent byte order on
  // both backends (S26).
  const themeOrderCommunity = await communities.create({
    name: 'Theme Byte Order Community',
  });
  for (const name of ['Banana', 'Zebra', 'apple']) {
    await themes.create({ name, communityId: themeOrderCommunity.id });
  }
  const themesAsc = await themes.findByCommunityId(themeOrderCommunity.id, {
    page: 1,
    limit: 10,
    sortBy: 'name',
    sortOrder: 'asc',
  });
  assert.equal(themesAsc.total, 3);
  assert.deepEqual(
    themesAsc.data.map((theme) => theme.name),
    ['apple', 'Banana', 'Zebra']
  );
  const themesDesc = await themes.findByCommunityId(themeOrderCommunity.id, {
    page: 1,
    limit: 10,
    sortBy: 'name',
    sortOrder: 'desc',
  });
  assert.deepEqual(
    themesDesc.data.map((theme) => theme.name),
    ['Zebra', 'Banana', 'apple']
  );

  // Theme coordinates must be numbers on every return path, and zero must
  // survive (not become null or a string). PostgreSQL numeric decodes through
  // Drizzle mode 'number'; SQLite stores real.
  const coordinateCommunity = await communities.create({
    name: 'Theme Coordinate Community',
  });
  const zeroCoordinates = {
    centerLat: 0,
    centerLong: 0,
    swBoundaryLat: -1,
    swBoundaryLong: 0,
    neBoundaryLat: 0,
    neBoundaryLong: 1,
  };
  const assertThemeCoordinates = (
    theme: Record<string, unknown> | null | undefined,
    expected: Record<string, number>,
    label: string
  ): void => {
    assert.ok(theme, `${label} must return a theme`);
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(typeof theme[key], 'number', `${label} ${key} type`);
      assert.equal(theme[key], value, `${label} ${key} value`);
    }
  };
  const zeroTheme = await themes.create({
    name: 'Zero Meridian Theme',
    description: 'equator and prime meridian',
    active: true,
    communityId: coordinateCommunity.id,
    ...zeroCoordinates,
  });
  const cid = coordinateCommunity.id;
  assertThemeCoordinates(zeroTheme, zeroCoordinates, 'create');
  assertThemeCoordinates(
    await themes.findById(zeroTheme.id),
    zeroCoordinates,
    'findById'
  );
  assertThemeCoordinates(
    await themes.findByIdAndCommunity(zeroTheme.id, cid),
    zeroCoordinates,
    'findByIdAndCommunity'
  );
  assertThemeCoordinates(
    (await themes.findByCommunityId(cid))[0],
    zeroCoordinates,
    'findByCommunityId'
  );
  assertThemeCoordinates(
    (await themes.findByCommunityId(cid, { page: 1, limit: 10 })).data[0],
    zeroCoordinates,
    'findByCommunityId paginated'
  );
  assertThemeCoordinates(
    (await themes.findByCommunityIdPaginated(cid, { page: 1, limit: 10 }))
      .themes[0],
    zeroCoordinates,
    'findByCommunityIdPaginated'
  );
  assertThemeCoordinates(
    (await themes.findActiveThemes(cid))[0],
    zeroCoordinates,
    'findActiveThemes'
  );
  assertThemeCoordinates(
    (await themes.searchByName(cid, 'meridian'))[0],
    zeroCoordinates,
    'searchByName'
  );
  assertThemeCoordinates(
    (await themes.searchByDescription(cid, 'equator'))[0],
    zeroCoordinates,
    'searchByDescription'
  );
  assertThemeCoordinates(
    (await themes.searchThemes(cid, { query: 'meridian', page: 1, limit: 10 }))
      .data[0],
    zeroCoordinates,
    'searchThemes'
  );
  assertThemeCoordinates(
    (await themes.searchActiveThemes(cid, 'meridian'))[0],
    zeroCoordinates,
    'searchActiveThemes'
  );
  const shifted = { ...zeroCoordinates, centerLat: 0.5, centerLong: -0.25 };
  assertThemeCoordinates(
    await themes.update(zeroTheme.id, { centerLat: 0.5, centerLong: -0.25 }),
    shifted,
    'update'
  );
  assertThemeCoordinates(
    await themes.updateByCommunity(zeroTheme.id, cid, {
      centerLat: 0,
      centerLong: 0,
    }),
    zeroCoordinates,
    'updateByCommunity'
  );
  assertThemeCoordinates(
    // Exercise a full-bounds update as well as the partial updates below.
    await themes.updateWithCommunityCheck(zeroTheme.id, cid, {
      swBoundaryLat: zeroCoordinates.swBoundaryLat,
      swBoundaryLong: zeroCoordinates.swBoundaryLong,
      neBoundaryLat: zeroCoordinates.neBoundaryLat,
      neBoundaryLong: zeroCoordinates.neBoundaryLong,
    }),
    zeroCoordinates,
    'updateWithCommunityCheck'
  );

  assert.equal(await themes.delete(mountainTheme.id), true);
  assert.equal(await themes.findById(mountainTheme.id), null);

  // --- Dual-backend additions: tenancy, normalized tags, deterministic
  // ordering, coordinate rounding and association ties. Each case uses fresh
  // communities and slugs so the totals asserted above never change.

  const { and, eq, sql } = await import('drizzle-orm');
  const { dialectOf, tablesFor } = await import('../src/db/dialect.js');
  const dialectTables = tablesFor(database as any);

  // 1. Speaker tenancy: validation is scoped to one community, tolerates
  // duplicate ids, and rejects unknown ids (SPEC-V2 Section 6.3).
  const tenancyCommunity = await communities.create({
    name: 'Speaker Tenancy Community',
  });
  const tenancyOtherCommunity = await communities.create({
    name: 'Speaker Tenancy Other Community',
  });
  const tenancySpeaker = await speakers.create({
    name: 'Tenancy Speaker Mana',
    communityId: tenancyCommunity.id,
  });
  const tenancyForeignSpeaker = await speakers.create({
    name: 'Tenancy Foreign Speaker',
    communityId: tenancyOtherCommunity.id,
  });
  assert.equal(
    await stories.validateSpeakersInCommunity(
      [tenancyForeignSpeaker.id],
      tenancyCommunity.id
    ),
    false,
    'a speaker from another community must not validate'
  );
  assert.equal(
    await stories.validateSpeakersInCommunity(
      [tenancySpeaker.id],
      tenancyCommunity.id
    ),
    true
  );
  assert.equal(
    await stories.validateSpeakersInCommunity(
      [tenancySpeaker.id, tenancySpeaker.id],
      tenancyCommunity.id
    ),
    true,
    'duplicate speaker ids must still validate'
  );
  assert.equal(
    await stories.validateSpeakersInCommunity([999999], tenancyCommunity.id),
    false,
    'a nonexistent speaker id must not validate'
  );

  // Association id lists are sets: duplicate ids validate against the distinct
  // count and create exactly one join row each (the join tables are unique on
  // story + target), on both backends.
  const tenancyPlace = await places.create({
    name: 'Tenancy Place Igarape',
    communityId: tenancyCommunity.id,
    latitude: -1.9,
    longitude: -48.9,
  });
  assert.equal(
    await stories.validatePlacesInCommunity(
      [tenancyPlace.id, tenancyPlace.id],
      tenancyCommunity.id
    ),
    true,
    'duplicate place ids must still validate against the distinct count'
  );
  const tenancyAuthor = await users.create({
    email: 'tenancy-duplicates@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Tenancy',
    lastName: 'Duplicates',
    communityId: tenancyCommunity.id,
  });
  const duplicateAssociationStory = await stories.create({
    title: 'Duplicate Association Story',
    slug: 'duplicate-association-story',
    communityId: tenancyCommunity.id,
    createdBy: tenancyAuthor.id,
    placeIds: [tenancyPlace.id, tenancyPlace.id],
    speakerIds: [tenancySpeaker.id, tenancySpeaker.id],
  });
  const duplicateAssociationRead = await stories.findByIdWithRelations(
    duplicateAssociationStory.id
  );
  assert.ok(
    duplicateAssociationRead,
    'the duplicate-association story must load with relations'
  );
  assert.equal(
    duplicateAssociationRead.places.length,
    1,
    'duplicate placeIds must read back exactly one place association'
  );
  assert.equal(
    duplicateAssociationRead.speakers.length,
    1,
    'duplicate speakerIds must read back exactly one speaker association'
  );

  // 2. Normalized tag matching (SPEC-V2 Section 6.3): NFC + lower-case on the
  // application side, so case and combining-mark variants match identically
  // on both backends. 'Café' is composed (NFC), 'Café' decomposed.
  const tagCommunity = await communities.create({
    name: 'Normalized Tag Community',
  });
  const tagAuthor = await users.create({
    email: 'normalized-tags@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Normalized',
    lastName: 'Tags',
    communityId: tagCommunity.id,
  });
  const tagWater = await stories.create({
    title: 'Tag Water Exact',
    slug: 'tag-water-exact',
    communityId: tagCommunity.id,
    createdBy: tagAuthor.id,
    tags: ['Water'],
  });
  const tagLower = await stories.create({
    title: 'Tag Water Lower',
    slug: 'tag-water-lower',
    communityId: tagCommunity.id,
    createdBy: tagAuthor.id,
    tags: ['water'],
  });
  const tagMixed = await stories.create({
    title: 'Tag Water Upper Land',
    slug: 'tag-water-upper-land',
    communityId: tagCommunity.id,
    createdBy: tagAuthor.id,
    tags: ['WATER', 'Land'],
  });
  const tagComposed = await stories.create({
    title: 'Tag Cafe Composed',
    slug: 'tag-cafe-composed',
    communityId: tagCommunity.id,
    createdBy: tagAuthor.id,
    // Composed (NFC) accent: e-acute as a single code point.
    tags: ['Café'],
  });
  const tagDecomposed = await stories.create({
    title: 'Tag Cafe Decomposed',
    slug: 'tag-cafe-decomposed',
    communityId: tagCommunity.id,
    createdBy: tagAuthor.id,
    // Decomposed (NFD) accent: 'e' plus combining acute.
    tags: ['Café'],
  });
  await stories.create({
    title: 'Tag Untagged Story',
    slug: 'tag-untagged-story',
    communityId: tagCommunity.id,
    createdBy: tagAuthor.id,
  });

  const tagWaterStories = await stories.findMany(
    { communityId: tagCommunity.id, tags: ['water'] },
    { page: 1, limit: 10 }
  );
  assert.equal(
    tagWaterStories.total,
    3,
    "tags ['water'] must match case variants"
  );
  assert.deepEqual(
    new Set(tagWaterStories.data.map((story) => story.id)),
    new Set([tagWater.id, tagLower.id, tagMixed.id])
  );

  const tagCafeStories = await stories.findMany(
    { communityId: tagCommunity.id, tags: ['CAFÉ'] },
    { page: 1, limit: 10 }
  );
  assert.equal(
    tagCafeStories.total,
    2,
    "tags ['CAFÉ'] (composed) must match both café stories"
  );
  assert.deepEqual(
    new Set(tagCafeStories.data.map((story) => story.id)),
    new Set([tagComposed.id, tagDecomposed.id])
  );

  const tagAnyStories = await stories.findMany(
    { communityId: tagCommunity.id, tags: ['Land', 'café'] },
    { page: 1, limit: 10 }
  );
  assert.equal(tagAnyStories.total, 3, 'tag filter is match-any');
  assert.deepEqual(
    new Set(tagAnyStories.data.map((story) => story.id)),
    new Set([tagMixed.id, tagComposed.id, tagDecomposed.id])
  );

  // Paged tag queries page the full match set in newest-first order
  // (createdAt desc, id desc) without duplicating or skipping rows.
  for (let index = 1; index < tagWaterStories.data.length; index += 1) {
    const previous = tagWaterStories.data[index - 1];
    const current = tagWaterStories.data[index];
    assert.ok(
      previous.createdAt.getTime() > current.createdAt.getTime() ||
        (previous.createdAt.getTime() === current.createdAt.getTime() &&
          previous.id > current.id),
      'tag query order must be createdAt desc, then id desc'
    );
  }
  const tagPageOne = await stories.findMany(
    { communityId: tagCommunity.id, tags: ['water'] },
    { page: 1, limit: 2 }
  );
  const tagPageTwo = await stories.findMany(
    { communityId: tagCommunity.id, tags: ['water'] },
    { page: 2, limit: 2 }
  );
  assert.equal(tagPageOne.total, 3);
  assert.equal(tagPageOne.totalPages, 2);
  assert.equal(tagPageTwo.total, 3);
  assert.equal(tagPageTwo.totalPages, 2);
  assert.equal(tagPageOne.data.length, 2);
  assert.equal(tagPageTwo.data.length, 1);
  assert.deepEqual(
    [...tagPageOne.data, ...tagPageTwo.data].map((story) => story.id),
    tagWaterStories.data.map((story) => story.id),
    'paged tag rows must be the full set in the same newest-first order'
  );
  assert.equal(
    new Set([...tagPageOne.data, ...tagPageTwo.data].map((story) => story.id))
      .size,
    3,
    'paged tag rows must not duplicate'
  );

  // An imported row whose tags column holds valid JSON that is not an array
  // must match no tag on either backend, without throwing.
  const malformedTagsStory = await stories.create({
    title: 'Malformed Tags Story',
    slug: 'malformed-tags-story',
    communityId: tagCommunity.id,
    createdBy: tagAuthor.id,
    tags: ['water'],
  });
  if (dialectOf(database) === 'postgresql') {
    await (database as any).execute(
      sql`UPDATE stories SET tags = '5'::jsonb WHERE id = ${malformedTagsStory.id}`
    );
  } else {
    await (database as any).run(
      sql`UPDATE stories SET tags = '5' WHERE id = ${malformedTagsStory.id}`
    );
  }
  const malformedTagQuery = await stories.findMany(
    { communityId: tagCommunity.id, tags: ['water'] },
    { page: 1, limit: 10 }
  );
  assert.equal(
    malformedTagQuery.total,
    3,
    'a non-array tags value must contribute no matches'
  );
  assert.equal(
    malformedTagQuery.data.some((story) => story.id === malformedTagsStory.id),
    false,
    'the malformed-tags story must match no tag query'
  );
  const malformedSoloQuery = await stories.findMany(
    { communityId: tagCommunity.id, tags: ['5'] },
    { page: 1, limit: 10 }
  );
  assert.equal(
    malformedSoloQuery.total,
    0,
    'a numeric tags value must not match a string tag'
  );

  // 3. findMany list rows (not findById) must carry associations in the
  // created placeIds order, and the speaker association.
  const listRowCommunity = await communities.create({
    name: 'List Row Relations Community',
  });
  const listRowAuthor = await users.create({
    email: 'list-row-relations@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'List',
    lastName: 'Row',
    communityId: listRowCommunity.id,
  });
  const listRowPlaceOne = await places.create({
    name: 'List Row Place One',
    communityId: listRowCommunity.id,
    latitude: -1.1,
    longitude: -48.1,
  });
  const listRowPlaceTwo = await places.create({
    name: 'List Row Place Two',
    communityId: listRowCommunity.id,
    latitude: -1.2,
    longitude: -48.2,
  });
  const listRowSpeaker = await speakers.create({
    name: 'List Row Speaker',
    communityId: listRowCommunity.id,
  });
  await stories.create({
    title: 'List Row Story',
    slug: 'list-row-story',
    communityId: listRowCommunity.id,
    createdBy: listRowAuthor.id,
    // Deliberately reversed place order so the read-back proves sortOrder.
    placeIds: [listRowPlaceTwo.id, listRowPlaceOne.id],
    speakerIds: [listRowSpeaker.id],
  });
  const listRowFound = await stories.findMany(
    { communityId: listRowCommunity.id },
    { page: 1, limit: 10 }
  );
  assert.equal(listRowFound.total, 1);
  const listRow = listRowFound.data[0];
  assert.deepEqual(
    listRow.places.map((place) => place.id),
    [listRowPlaceTwo.id, listRowPlaceOne.id],
    'findMany rows must keep the created place order'
  );
  assert.deepEqual(
    listRow.speakers.map((speaker) => speaker.id),
    [listRowSpeaker.id],
    'findMany rows must carry the speaker association'
  );

  // 4. Search matches the title or description branch alone.
  const searchBranchCommunity = await communities.create({
    name: 'Search Branch Community',
  });
  const searchBranchAuthor = await users.create({
    email: 'search-branch@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Search',
    lastName: 'Branch',
    communityId: searchBranchCommunity.id,
  });
  const titleOnlyStory = await stories.create({
    title: 'Heron Morning',
    description: 'An ordinary morning by the water',
    slug: 'heron-morning',
    communityId: searchBranchCommunity.id,
    createdBy: searchBranchAuthor.id,
  });
  const descriptionOnlyStory = await stories.create({
    title: 'Raptor Watch',
    description: 'A kestrel hovers over the field',
    slug: 'raptor-watch',
    communityId: searchBranchCommunity.id,
    createdBy: searchBranchAuthor.id,
  });
  const heronFound = await stories.findMany(
    { communityId: searchBranchCommunity.id, search: 'heron' },
    { page: 1, limit: 10 }
  );
  assert.equal(heronFound.total, 1);
  assert.deepEqual(
    heronFound.data.map((story) => story.id),
    [titleOnlyStory.id],
    "search 'heron' must match only the title branch"
  );
  const kestrelFound = await stories.findMany(
    { communityId: searchBranchCommunity.id, search: 'KESTREL' },
    { page: 1, limit: 10 }
  );
  assert.equal(kestrelFound.total, 1);
  assert.deepEqual(
    kestrelFound.data.map((story) => story.id),
    [descriptionOnlyStory.id],
    "search 'KESTREL' must match only the description branch"
  );

  // 5. Equal createdAt values must fall back to descending id so pages
  // neither duplicate nor skip rows.
  const equalTimeCommunity = await communities.create({
    name: 'Equal Timestamp Community',
  });
  const equalTimeAuthor = await users.create({
    email: 'equal-timestamps@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Equal',
    lastName: 'Timestamp',
    communityId: equalTimeCommunity.id,
  });
  const equalTimeStories: Array<{ id: number }> = [];
  for (const [title, slug] of [
    ['Equal Timestamp One', 'equal-timestamp-one'],
    ['Equal Timestamp Two', 'equal-timestamp-two'],
    ['Equal Timestamp Three', 'equal-timestamp-three'],
  ]) {
    equalTimeStories.push(
      await stories.create({
        title,
        slug,
        communityId: equalTimeCommunity.id,
        createdBy: equalTimeAuthor.id,
      })
    );
  }
  const equalInstant = new Date('2026-03-15T12:00:00Z');
  await (database as any)
    .update(dialectTables.stories)
    .set({ createdAt: equalInstant })
    .where(eq(dialectTables.stories.communityId, equalTimeCommunity.id));
  const equalTimePage = await stories.findMany(
    { communityId: equalTimeCommunity.id },
    { page: 1, limit: 10 }
  );
  assert.equal(equalTimePage.total, 3);
  for (const story of equalTimePage.data) {
    assert.equal(
      story.createdAt.getTime(),
      equalInstant.getTime(),
      'forced createdAt must round-trip identically'
    );
  }
  const expectedDescendingIds = equalTimeStories
    .map((story) => story.id)
    .sort((left, right) => right - left);
  assert.deepEqual(
    equalTimePage.data.map((story) => story.id),
    expectedDescendingIds,
    'equal createdAt must order by descending id'
  );
  const equalPageOne = await stories.findMany(
    { communityId: equalTimeCommunity.id },
    { page: 1, limit: 2 }
  );
  const equalPageTwo = await stories.findMany(
    { communityId: equalTimeCommunity.id },
    { page: 2, limit: 2 }
  );
  assert.deepEqual(
    [...equalPageOne.data, ...equalPageTwo.data].map((story) => story.id),
    expectedDescendingIds,
    'paged equal-timestamp rows must not duplicate or skip'
  );

  // 6. Equal theme names tiebreak by id in both sort directions.
  const twinThemeCommunity = await communities.create({
    name: 'Twin Theme Community',
  });
  const twinThemes: Array<{ id: number }> = [
    await themes.create({
      name: 'Twin Theme',
      communityId: twinThemeCommunity.id,
    }),
    await themes.create({
      name: 'Twin Theme',
      communityId: twinThemeCommunity.id,
    }),
    await themes.create({
      name: 'Twin Theme',
      communityId: twinThemeCommunity.id,
    }),
  ];
  const twinThemeAsc = await themes.findByCommunityId(twinThemeCommunity.id, {
    page: 1,
    limit: 10,
    sortBy: 'name',
    sortOrder: 'asc',
  });
  assert.equal(twinThemeAsc.total, 3);
  assert.deepEqual(
    twinThemeAsc.data.map((theme) => theme.id),
    twinThemes.map((theme) => theme.id),
    'equal names must tiebreak by ascending id'
  );
  const twinThemeDesc = await themes.findByCommunityId(twinThemeCommunity.id, {
    page: 1,
    limit: 10,
    sortBy: 'name',
    sortOrder: 'desc',
  });
  assert.deepEqual(
    twinThemeDesc.data.map((theme) => theme.id),
    [...twinThemes].reverse().map((theme) => theme.id),
    'equal names must tiebreak by descending id in desc order'
  );

  // 7. countByCommunityId must keep the community predicate when combined
  // with active and search-term filters; a matching active theme in another
  // community must not leak into the count.
  const countedCommunity = await communities.create({
    name: 'Counted Themes Community',
  });
  const rivalCountedCommunity = await communities.create({
    name: 'Rival Counted Themes Community',
  });
  await themes.create({
    name: 'Estuary Active Theme',
    active: true,
    communityId: countedCommunity.id,
  });
  await themes.create({
    name: 'Estuary Dormant Theme',
    active: false,
    communityId: countedCommunity.id,
  });
  await themes.create({
    name: 'Estuary Rival Theme',
    active: true,
    communityId: rivalCountedCommunity.id,
  });
  assert.equal(await themes.countByCommunityId(countedCommunity.id), 2);
  assert.equal(
    await themes.countByCommunityId(countedCommunity.id, {
      activeOnly: true,
      searchTerm: 'estuary',
    }),
    1,
    "the rival community's active matching theme must not be counted"
  );
  assert.equal(
    await themes.countByCommunityId(rivalCountedCommunity.id, {
      activeOnly: true,
      searchTerm: 'estuary',
    }),
    1
  );

  // 8. Theme coordinates round to 6 decimals in the application so both
  // backends store and return the same value.
  const roundingCommunity = await communities.create({
    name: 'Rounding Coordinates Community',
  });
  const roundedTheme = await themes.create({
    name: 'Rounded Coordinates Theme',
    communityId: roundingCommunity.id,
    centerLat: 1.23456789,
  });
  assert.equal(
    (roundedTheme as any).centerLat,
    1.234568,
    'themes.create must round centerLat to 6 decimals'
  );
  const roundedRead = await themes.findById(roundedTheme.id);
  assert.ok(roundedRead, 'themes.findById must return the rounded theme');
  assert.equal(
    (roundedRead as any).centerLat,
    1.234568,
    'themes.findById must read the rounded centerLat back'
  );
  const roundedUpdate = await themes.update(roundedTheme.id, {
    centerLong: -2.0000004,
  });
  assert.ok(roundedUpdate, 'themes.update must return the rounded theme');
  assert.equal(
    (roundedUpdate as any).centerLong,
    -2,
    'themes.update must round centerLong -2.0000004 to -2'
  );
  const roundedReread = await themes.findById(roundedTheme.id);
  assert.ok(roundedReread, 'themes.findById must reread the rounded theme');
  assert.equal((roundedReread as any).centerLat, 1.234568);
  assert.equal((roundedReread as any).centerLong, -2);

  // 8b. Partial bound writes and permissive-but-valid bound shapes (equal
  // latitudes, antimeridian-wrapping longitudes) must behave identically on
  // both backends. A fresh community keeps the earlier count/order assertions
  // independent of these rows.
  const boundsCommunity = await communities.create({
    name: 'Partial Bounds Community',
  });
  const wrappedBoundsTheme = await themes.create({
    name: 'Wrapped Bounds Theme',
    communityId: boundsCommunity.id,
    swBoundaryLat: 5,
    neBoundaryLat: 5,
    swBoundaryLong: 170,
    neBoundaryLong: -170,
  });
  assertThemeCoordinates(
    wrappedBoundsTheme,
    {
      swBoundaryLat: 5,
      neBoundaryLat: 5,
      swBoundaryLong: 170,
      neBoundaryLong: -170,
    },
    'equal/wrapped bounds'
  );
  assert.deepEqual(
    await themes.validateGeographicBounds(wrappedBoundsTheme.id),
    { isValid: true, errors: [] },
    'equal latitudes and wrapping longitudes must validate'
  );

  // Supplying one bound must not clear or invent the other bounds.
  const partialBoundsTheme = await themes.create({
    name: 'Partial Bounds Update Theme',
    communityId: boundsCommunity.id,
  });
  const southBoundOnly = await themes.update(partialBoundsTheme.id, {
    swBoundaryLat: 5,
  });
  assert.ok(southBoundOnly, 'themes.update must return the partial theme');
  assert.equal((southBoundOnly as any).swBoundaryLat, 5);
  for (const field of [
    'swBoundaryLong',
    'neBoundaryLat',
    'neBoundaryLong',
    'centerLat',
    'centerLong',
  ]) {
    assert.equal(
      (southBoundOnly as any)[field],
      null,
      `themes.update swBoundaryLat alone must leave ${field} null`
    );
  }
  const northBoundOnly = await themes.update(partialBoundsTheme.id, {
    neBoundaryLat: 10,
  });
  assert.ok(northBoundOnly, 'themes.update must return the updated bounds');
  assert.equal((northBoundOnly as any).swBoundaryLat, 5);
  assert.equal((northBoundOnly as any).neBoundaryLat, 10);
  assert.equal((northBoundOnly as any).neBoundaryLong, null);
  assert.deepEqual(
    await themes.validateGeographicBounds(partialBoundsTheme.id),
    { isValid: true, errors: [] },
    'partial bounds must validate'
  );

  // A lone northeast latitude is valid on its own: the pair is never supplied
  // together, so no southwest comparison applies.
  const loneNorthBoundsTheme = await themes.create({
    name: 'Lone North Bound Theme',
    communityId: boundsCommunity.id,
  });
  const loneNorth = await themes.update(loneNorthBoundsTheme.id, {
    neBoundaryLat: -5,
  });
  assert.ok(loneNorth, 'themes.update must return the lone north bound theme');
  assert.equal((loneNorth as any).neBoundaryLat, -5);
  assert.equal((loneNorth as any).swBoundaryLat, null);
  assert.equal((loneNorth as any).swBoundaryLong, null);
  assert.equal((loneNorth as any).neBoundaryLong, null);
  assert.deepEqual(
    await themes.validateGeographicBounds(loneNorthBoundsTheme.id),
    { isValid: true, errors: [] },
    'a lone northeast latitude must validate'
  );

  // 9. Association rows with equal sortOrder fall back to join-row id order,
  // which is not necessarily place id order.
  const tieOrderCommunity = await communities.create({
    name: 'Association Tie Order Community',
  });
  const tieOrderAuthor = await users.create({
    email: 'tie-order@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Tie',
    lastName: 'Order',
    communityId: tieOrderCommunity.id,
  });
  const tiePlaceLow = await places.create({
    name: 'Tie Place Low Id',
    communityId: tieOrderCommunity.id,
    latitude: -1.7,
    longitude: -48.7,
  });
  const tiePlaceHigh = await places.create({
    name: 'Tie Place High Id',
    communityId: tieOrderCommunity.id,
    latitude: -1.8,
    longitude: -48.8,
  });
  const tieStory = await stories.create({
    title: 'Tie Order Story',
    slug: 'tie-order-story',
    communityId: tieOrderCommunity.id,
    createdBy: tieOrderAuthor.id,
    // The higher place id is inserted first, so its join row has the lower
    // join-row id.
    placeIds: [tiePlaceHigh.id, tiePlaceLow.id],
  });
  await (database as any)
    .update(dialectTables.storyPlaces)
    .set({ sortOrder: 7 })
    .where(eq(dialectTables.storyPlaces.storyId, tieStory.id));
  const tieRead = await stories.findByIdWithRelations(tieStory.id);
  assert.ok(tieRead, 'the tie-order story must load with relations');
  assert.deepEqual(
    tieRead.places.map((place) => place.id),
    [tiePlaceHigh.id, tiePlaceLow.id],
    'equal sortOrder must fall back to join-row id order'
  );

  // 10. Multi-batch tag scan: 300 stories exceed the 128-row keyset batch, so
  // the tag filter must carry its cursor across batches without duplicating or
  // skipping matches on later pages, on both backends.
  const batchScanCommunity = await communities.create({
    name: 'Batch Tag Scan Community',
  });
  const batchScanAuthor = await users.create({
    email: 'batch-tag-scan@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Batch',
    lastName: 'Scan',
    communityId: batchScanCommunity.id,
  });
  const batchScanStories: Array<{ id: number }> = [];
  for (let index = 0; index < 300; index += 1) {
    const isBatchMatch = index % 3 === 0;
    batchScanStories.push(
      await stories.create({
        title: `Batch Scan ${index}`,
        slug: `batch-scan-${index}`,
        communityId: batchScanCommunity.id,
        createdBy: batchScanAuthor.id,
        tags: [isBatchMatch ? 'Batch' : 'Other'],
      })
    );
  }
  // The create API takes no timestamps, so force distinct descending instants
  // (one second per story, creation order) to keep the page order known:
  // story N is always newer than story N - 1.
  const batchBaseInstant = new Date('2026-06-01T00:00:00Z').getTime();
  for (const [index, story] of batchScanStories.entries()) {
    await (database as any)
      .update(dialectTables.stories)
      .set({ createdAt: new Date(batchBaseInstant + index * 1000) })
      .where(eq(dialectTables.stories.id, story.id));
  }
  // Newest-first match order: every 3rd story, newest (highest index) first.
  const batchMatchIdsNewestFirst = batchScanStories
    .filter((_, index) => index % 3 === 0)
    .map((story) => story.id)
    .reverse();
  assert.equal(batchMatchIdsNewestFirst.length, 100);

  const batchFirstPage = await stories.findMany(
    { communityId: batchScanCommunity.id, tags: ['batch'] },
    { page: 1, limit: 20 }
  );
  assert.equal(
    batchFirstPage.total,
    100,
    "tags ['batch'] must count all 100 case-insensitive matches"
  );
  assert.equal(batchFirstPage.totalPages, 5);

  // Page 5 must hold the 20 oldest matches, still in newest-first order.
  const batchLastPage = await stories.findMany(
    { communityId: batchScanCommunity.id, tags: ['batch'] },
    { page: 5, limit: 20 }
  );
  assert.deepEqual(
    batchLastPage.data.map((story) => story.id),
    batchMatchIdsNewestFirst.slice(80),
    'page 5 must be the 20 oldest matches, exact ids, newest-first'
  );

  const batchBeyondEnd = await stories.findMany(
    { communityId: batchScanCommunity.id, tags: ['batch'] },
    { page: 6, limit: 20 }
  );
  assert.deepEqual(
    batchBeyondEnd.data,
    [],
    'a page beyond the end must return no rows'
  );
  assert.equal(
    batchBeyondEnd.total,
    100,
    'a page beyond the end must keep the full total'
  );

  // The union of every page is exactly the full match set, with no duplicates.
  const batchUnionIds: number[] = [];
  for (let page = 1; page <= 5; page += 1) {
    const pageResult = await stories.findMany(
      { communityId: batchScanCommunity.id, tags: ['batch'] },
      { page, limit: 20 }
    );
    assert.equal(pageResult.total, 100, `page ${page} must keep the total`);
    batchUnionIds.push(...pageResult.data.map((story) => story.id));
  }
  assert.deepEqual(
    new Set(batchUnionIds),
    new Set(batchMatchIdsNewestFirst),
    'the union of all 5 pages must equal the 100 matching ids'
  );
  assert.equal(
    batchUnionIds.length,
    new Set(batchUnionIds).size,
    'no page may repeat a matching id'
  );

  // 11. NULL sortOrder sorts after every numeric sortOrder on both backends
  // (SQLite natively sorts NULL first, PostgreSQL last), in both the
  // findByIdWithRelations and the findMany list rows.
  const nullSortCommunity = await communities.create({
    name: 'Null Sort Order Community',
  });
  const nullSortAuthor = await users.create({
    email: 'null-sort-order@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Null',
    lastName: 'Sort',
    communityId: nullSortCommunity.id,
  });
  const nullSortPlaceA = await places.create({
    name: 'Null Sort Place A',
    communityId: nullSortCommunity.id,
    latitude: -2.1,
    longitude: -48.1,
  });
  const nullSortPlaceB = await places.create({
    name: 'Null Sort Place B',
    communityId: nullSortCommunity.id,
    latitude: -2.2,
    longitude: -48.2,
  });
  const nullSortPlaceC = await places.create({
    name: 'Null Sort Place C',
    communityId: nullSortCommunity.id,
    latitude: -2.3,
    longitude: -48.3,
  });
  const nullSortStory = await stories.create({
    title: 'Null Sort Order Story',
    slug: 'null-sort-order-story',
    communityId: nullSortCommunity.id,
    createdBy: nullSortAuthor.id,
    placeIds: [nullSortPlaceA.id, nullSortPlaceB.id, nullSortPlaceC.id],
  });
  // Created sortOrder values are 0, 1, 2; rewrite them to null, 0, 1.
  const nullSortAssignments: Array<[typeof nullSortPlaceA, number | null]> = [
    [nullSortPlaceA, null],
    [nullSortPlaceB, 0],
    [nullSortPlaceC, 1],
  ];
  for (const [place, sortOrder] of nullSortAssignments) {
    await (database as any)
      .update(dialectTables.storyPlaces)
      .set({ sortOrder })
      .where(
        and(
          eq(dialectTables.storyPlaces.storyId, nullSortStory.id),
          eq(dialectTables.storyPlaces.placeId, place.id)
        )
      );
  }
  const nullSortRead = await stories.findByIdWithRelations(nullSortStory.id);
  assert.ok(nullSortRead, 'the null-sort story must load with relations');
  assert.deepEqual(
    nullSortRead.places.map((place) => place.id),
    [nullSortPlaceB.id, nullSortPlaceC.id, nullSortPlaceA.id],
    'findByIdWithRelations must order sortOrder 0, 1 first and NULL last'
  );
  const nullSortList = await stories.findMany(
    { communityId: nullSortCommunity.id },
    { page: 1, limit: 10 }
  );
  assert.equal(nullSortList.total, 1);
  assert.deepEqual(
    nullSortList.data[0].places.map((place) => place.id),
    [nullSortPlaceB.id, nullSortPlaceC.id, nullSortPlaceA.id],
    'findMany list rows must also order the NULL sortOrder last'
  );

  // 12. SPEC-V2 §§2/11 drops the elder-only list policy on both backends:
  // the deprecated culturalRestrictions filter input must not select or
  // discard legacy metadata, so elderOnly true and false rows are both kept
  // (ported from the elder-only file list contract case).
  const policyCommunity = await communities.create({
    name: 'Elder Policy Community',
  });
  const policyOtherCommunity = await communities.create({
    name: 'Elder Policy Other Community',
  });
  const policyUploader = await users.create({
    email: 'elder-policy@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Elder',
    lastName: 'Policy',
    communityId: policyCommunity.id,
  });
  const policyOtherUploader = await users.create({
    email: 'elder-policy-other@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Other',
    lastName: 'Uploader',
    communityId: policyOtherCommunity.id,
  });
  const policyFileIds: string[] = [];
  for (const [name, tenant, uploader, elderOnly] of [
    ['Elder Policy Ordinary', policyCommunity.id, policyUploader.id, false],
    ['Elder Policy Restricted', policyCommunity.id, policyUploader.id, true],
    [
      'Elder Policy Foreign',
      policyOtherCommunity.id,
      policyOtherUploader.id,
      true,
    ],
  ] as const) {
    const file = await files.create({
      filename: name,
      originalName: name,
      path: `contract/${name}.mp3`,
      url: 'https://example.test/elder-policy.mp3',
      mimeType: 'audio/mpeg',
      size: 123,
      communityId: tenant,
      uploadedBy: uploader,
      // #192 slice 2: JSON-mode column — the object itself, on both backends.
      culturalRestrictions: elderOnly ? { elderOnly } : {},
    });
    policyFileIds.push(file.id);
  }
  for (const elderOnly of [true, false]) {
    const policyResult = await files.findByCommunity(policyCommunity.id, {
      search: 'Elder Policy',
      culturalRestrictions: { elderOnly },
      orderBy: 'filename',
      orderDirection: 'asc',
    });
    assert.deepEqual(
      policyResult.data.map((row) => row.id),
      policyFileIds.slice(0, 1),
      `held cultural restrictions must be absent before file pagination`
    );
    assert.equal(policyResult.meta.total, 1);
    const restricted = await files.findById(
      policyFileIds[1],
      policyCommunity.id
    );
    assert.deepEqual(
      typeof restricted?.culturalRestrictions === 'string'
        ? JSON.parse(restricted.culturalRestrictions)
        : restricted?.culturalRestrictions,
      { elderOnly: true },
      'held metadata remains preserved for explicit disposition'
    );
  }

  // 12a. #192 slice 2: files.metadata and files.cultural_restrictions are
  // JSON columns on BOTH backends. A write takes the object and stores the
  // JSON value itself — a jsonb object on PostgreSQL, the JSON text on
  // SQLite — never a JSON-encoded string (the V1 pre-encoding, which
  // PostgreSQL kept as a jsonb string scalar). A legacy row that still holds
  // that string reads back as the object on both backends; a legacy
  // restriction stays held, and one that cannot be decoded fails closed.
  {
    const isPg = dialectOf(database) === 'postgresql';
    const backendName = isPg ? 'PostgreSQL' : 'SQLite';
    const jsonCommunity = await communities.create({
      name: 'File JSON Community',
    });
    const jsonUploader = await users.create({
      email: 'file-json@example.test',
      passwordHash: 'repository-contract-hash',
      firstName: 'File',
      lastName: 'Json',
      communityId: jsonCommunity.id,
    });
    const jsonMetadata = { width: 640, height: 480, caption: 'River "bend"' };
    const jsonFile = await files.create({
      filename: 'json-parity.png',
      originalName: 'json-parity.png',
      path: 'contract/json-parity.png',
      url: 'https://example.test/json-parity.png',
      mimeType: 'image/png',
      size: 3,
      communityId: jsonCommunity.id,
      uploadedBy: jsonUploader.id,
      metadata: jsonMetadata,
      culturalRestrictions: {},
    });

    // Storage oracle read straight from the table: the stored text and which
    // JSON type it is, bypassing every repository and column decoder.
    const rawJson = async (fileId: string) => {
      const query = isPg
        ? sql`SELECT jsonb_typeof(metadata) AS metadata_kind,
                    jsonb_typeof(cultural_restrictions) AS restrictions_kind,
                    metadata::text AS metadata_text,
                    cultural_restrictions::text AS restrictions_text
               FROM files WHERE id = ${fileId}`
        : sql`SELECT CASE WHEN json_valid(metadata) THEN json_type(metadata) END AS metadata_kind,
                    CASE WHEN json_valid(cultural_restrictions) THEN json_type(cultural_restrictions) END AS restrictions_kind,
                    metadata AS metadata_text,
                    cultural_restrictions AS restrictions_text
               FROM files WHERE id = ${fileId}`;
      const result = isPg
        ? await (database as any).execute(query)
        : await (database as any).all(query);
      const rows: any[] = Array.isArray(result) ? result : result.rows;
      assert.equal(rows.length, 1, `files row ${fileId} must exist`);
      return rows[0] as {
        metadata_kind: string | null;
        restrictions_kind: string | null;
        metadata_text: string | null;
        restrictions_text: string | null;
      };
    };

    // A row V1 wrote: JSON.stringify() output before the insert. SQLite
    // holds that JSON text; PostgreSQL holds it as a jsonb string scalar.
    const insertLegacy = async (
      metadataText: string | null,
      restrictionsText: string | null
    ) => {
      const fileId = randomUUID();
      const path = `contract/legacy/${fileId}.png`;
      if (isPg) {
        const jsonText = (text: string | null) =>
          text === null ? sql`NULL` : sql`to_jsonb(${text}::text)`;
        await (database as any).execute(sql`
          INSERT INTO files (id, filename, original_name, path, url, mime_type, size,
                             community_id, uploaded_by, metadata, cultural_restrictions,
                             created_at, updated_at)
          VALUES (${fileId}, 'legacy.png', 'legacy.png', ${path},
                  ${`https://example.test/${path}`}, 'image/png', 3,
                  ${jsonCommunity.id}, ${jsonUploader.id},
                  ${jsonText(metadataText)}, ${jsonText(restrictionsText)},
                  now(), now())
        `);
      } else {
        const now = Date.now();
        await (database as any).run(sql`
          INSERT INTO files (id, filename, original_name, path, url, mime_type, size,
                             community_id, uploaded_by, metadata, cultural_restrictions,
                             is_active, created_at, updated_at)
          VALUES (${fileId}, 'legacy.png', 'legacy.png', ${path},
                  ${`https://example.test/${path}`}, 'image/png', 3,
                  ${jsonCommunity.id}, ${jsonUploader.id},
                  ${metadataText}, ${restrictionsText}, 1, ${now}, ${now})
        `);
      }
      return { fileId, path };
    };

    // getFile reads only; it never touches the upload directory.
    const unusedUploadDir = join(tmpdir(), 'tsapi-file-json-contract-unused');
    const { FileService } = await import('../src/services/file.service.js');
    const service = new FileService(
      unusedUploadDir,
      {
        uploadDir: unusedUploadDir,
        maxFileSizes: { image: 1, audio: 1, video: 1 },
        allowedImageTypes: [],
        allowedAudioTypes: [],
        allowedVideoTypes: [],
        enableMetadataExtraction: false,
        streamingThreshold: 1,
        enableAuditLogging: false,
      },
      files as any
    );

    const stored = await rawJson(jsonFile.id);
    assert.equal(
      stored.metadata_kind,
      'object',
      `${backendName}: files.metadata must hold the JSON object, not a JSON string`
    );
    assert.equal(
      stored.restrictions_kind,
      'object',
      `${backendName}: files.cultural_restrictions must hold the JSON object, not a JSON string`
    );
    assert.deepEqual(
      JSON.parse(stored.metadata_text!),
      jsonMetadata,
      `${backendName}: the stored metadata must equal what was written`
    );
    assert.deepEqual(JSON.parse(stored.restrictions_text!), {});
    if (!isPg) {
      // Single-encoded: the column text is the object's JSON itself.
      assert.equal(
        stored.metadata_text,
        JSON.stringify(jsonMetadata),
        'SQLite must hold the JSON text, not a JSON string of it'
      );
    }
    const reread = await files.findById(jsonFile.id, jsonCommunity.id);
    assert.deepEqual(
      reread?.metadata,
      jsonMetadata,
      `${backendName}: the repository must return the metadata object`
    );
    assert.deepEqual(reread?.culturalRestrictions, {});

    // A legacy row with metadata and an empty restriction is served, and the
    // service returns the objects on both backends.
    const legacyMetadata = { width: 320, height: 200 };
    const legacy = await insertLegacy(
      JSON.stringify(legacyMetadata),
      JSON.stringify({})
    );
    const legacyBefore = await rawJson(legacy.fileId);
    assert.equal(
      legacyBefore.metadata_kind,
      isPg ? 'string' : 'object',
      `${backendName}: fixture — V1 stored a jsonb string scalar on PostgreSQL and JSON text on SQLite`
    );
    const legacyServed = await service.getFile(
      legacy.fileId,
      jsonUploader.id,
      jsonCommunity.id
    );
    assert.deepEqual(
      legacyServed.metadata,
      legacyMetadata,
      `${backendName}: a legacy row must read back as the object through the service`
    );
    assert.deepEqual(legacyServed.culturalRestrictions, {});
    assert.deepEqual(
      await rawJson(legacy.fileId),
      legacyBefore,
      `${backendName}: a read must never rewrite stored evidence`
    );

    // A legacy non-empty restriction has no implicit audience: still held,
    // for the uploader too, and absent from the community list.
    const held = await insertLegacy(
      JSON.stringify({ width: 1 }),
      JSON.stringify({ elderOnly: true })
    );
    await assert.rejects(
      service.getFile(held.fileId, jsonUploader.id, jsonCommunity.id),
      /File not found/
    );
    const jsonList = await files.findByCommunity(jsonCommunity.id, {
      orderBy: 'filename',
      orderDirection: 'asc',
    });
    assert.equal(
      jsonList.meta.total,
      2,
      `${backendName}: held files are not listed`
    );
    assert.deepEqual(
      jsonList.data.find((row) => row.id === legacy.fileId)?.metadata,
      legacyMetadata,
      `${backendName}: the list decodes a legacy row like getFile does`
    );

    // A restriction that cannot be decoded is unknown metadata: fail closed,
    // whatever the backend hands the reader.
    const undecodable = await insertLegacy(null, 'not json');
    await assert.rejects(
      service.getFile(undecodable.fileId, jsonUploader.id, jsonCommunity.id),
      /File not found/,
      `${backendName}: an undecodable restriction must read as File not found on every backend`
    );
    assert.equal(
      (
        await files.validateFileAccess(
          [undecodable.path],
          jsonUploader.id,
          jsonCommunity.id
        )
      ).valid,
      false,
      `${backendName}: an undecodable restriction must never validate file access`
    );

    // A stored JSON null is not SQL NULL: on SQLite/D1 the text 'null'
    // decodes through the JSON-mode column to the JS value null, and on
    // PostgreSQL the legacy shape is a jsonb string scalar carrying 'null'.
    // Either way it is a stored restriction value and must stay held —
    // a JS-level `!== null` check cannot tell it from an absent restriction.
    const jsonNull = await insertLegacy(JSON.stringify({ width: 1 }), 'null');
    await assert.rejects(
      service.getFile(jsonNull.fileId, jsonUploader.id, jsonCommunity.id),
      /File not found/,
      `${backendName}: a JSON null restriction must stay held in getFile`
    );
    assert.equal(
      (
        await files.validateFileAccess(
          [jsonNull.path],
          jsonUploader.id,
          jsonCommunity.id
        )
      ).valid,
      false,
      `${backendName}: a JSON null restriction must never validate file access`
    );

    // An array restriction is `typeof 'object'`; path validation must fail
    // closed on it instead of reading `elderOnly` off it as unrestricted.
    const arrayRestriction = await insertLegacy(null, '[]');
    await assert.rejects(
      service.getFile(
        arrayRestriction.fileId,
        jsonUploader.id,
        jsonCommunity.id
      ),
      /File not found/,
      `${backendName}: an array restriction must stay held in getFile`
    );
    assert.equal(
      (
        await files.validateFileAccess(
          [arrayRestriction.path],
          jsonUploader.id,
          jsonCommunity.id
        )
      ).valid,
      false,
      `${backendName}: an array restriction must never validate file access`
    );
  }

  // 13. Keyset cursor across a full tie: 300 stories share one identical
  // whole-second instant, and matches/non-matches alternate so both sides of
  // the 128-row scan batch boundary are mixed. The cursor must carry
  // (createdAt equal, id < cursorId) rows into later batches without
  // duplicating or skipping matches on any page, on both backends.
  const tieCursorCommunity = await communities.create({
    name: 'Tie Cursor Community',
  });
  const tieCursorAuthor = await users.create({
    email: 'tie-cursor@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Tie',
    lastName: 'Cursor',
    communityId: tieCursorCommunity.id,
  });
  const tieCursorStories: Array<{ id: number }> = [];
  for (let index = 0; index < 300; index += 1) {
    const isTieMatch = index % 2 === 0;
    tieCursorStories.push(
      await stories.create({
        title: `Tie Cursor ${index}`,
        slug: `tie-cursor-${index}`,
        communityId: tieCursorCommunity.id,
        createdBy: tieCursorAuthor.id,
        tags: [isTieMatch ? 'Tie' : 'Other'],
      })
    );
  }
  // Every one of the 300 shares one identical whole-second instant T...
  const tieInstant = new Date('2026-01-01T00:00:00Z');
  await (database as any)
    .update(dialectTables.stories)
    .set({ createdAt: tieInstant })
    .where(eq(dialectTables.stories.communityId, tieCursorCommunity.id));
  // ...and one newer non-matching story sits one hour above the tie, so the
  // scan must step over it into the tied block and back out again.
  const tieNewerStory = await stories.create({
    title: 'Tie Cursor Newer Untagged',
    slug: 'tie-cursor-newer-untagged',
    communityId: tieCursorCommunity.id,
    createdBy: tieCursorAuthor.id,
    tags: ['Untagged-other'],
  });
  await (database as any)
    .update(dialectTables.stories)
    .set({ createdAt: new Date(tieInstant.getTime() + 60 * 60 * 1000) })
    .where(eq(dialectTables.stories.id, tieNewerStory.id));

  const tieMatchIds = tieCursorStories
    .filter((_, index) => index % 2 === 0)
    .map((story) => story.id);
  assert.equal(tieMatchIds.length, 150);
  const tieExpectedDescending = [...tieMatchIds].sort(
    (left, right) => right - left
  );

  const tieFirstPage = await stories.findMany(
    { communityId: tieCursorCommunity.id, tags: ['tie'] },
    { page: 1, limit: 40 }
  );
  assert.equal(tieFirstPage.total, 150);
  assert.equal(tieFirstPage.totalPages, 4);

  const tiePagedIds: number[] = [];
  let tiePageFourIds: number[] = [];
  for (let page = 1; page <= 4; page += 1) {
    const pageResult = await stories.findMany(
      { communityId: tieCursorCommunity.id, tags: ['tie'] },
      { page, limit: 40 }
    );
    assert.equal(pageResult.total, 150, `tie page ${page} must keep the total`);
    const pageIds = pageResult.data.map((story) => story.id);
    assert.deepEqual(
      pageIds,
      [...pageIds].sort((left, right) => right - left),
      `tie page ${page} must be in descending id order (all share one instant)`
    );
    tiePagedIds.push(...pageIds);
    if (page === 4) {
      tiePageFourIds = pageIds;
    }
  }
  assert.equal(
    new Set(tiePagedIds).size,
    150,
    'tied pages must not repeat a matching id'
  );
  assert.deepEqual(
    new Set(tiePagedIds),
    new Set(tieMatchIds),
    'the union of the 4 tied pages must be exactly the 150 matching ids'
  );
  assert.deepEqual(
    tiePagedIds,
    tieExpectedDescending,
    'tied pages concatenated must be the full id-descending order'
  );
  assert.deepEqual(
    tiePageFourIds,
    tieExpectedDescending.slice(120),
    'tie page 4 must be exactly the 30 lowest matching ids'
  );

  // 14. #192: timestamps are millisecond precision on EVERY backend —
  // SQLite/D1 stores Unix milliseconds and PostgreSQL columns are
  // timestamp(3). Rows whose createdAt instants differ by 1-2 ms must order
  // deterministically newest-first identically on both backends (a
  // seconds-precision backend would tie them and fall back to id order), and
  // a Date with millisecond components must round-trip exactly.
  {
    const msCommunity = await communities.create({
      name: 'Millisecond Order Community',
    });
    const msAuthor = await users.create({
      email: 'millisecond-order@example.test',
      passwordHash: 'repository-contract-hash',
      firstName: 'Millisecond',
      lastName: 'Order',
      communityId: msCommunity.id,
    });
    // Creation order is newest-instant FIRST, so every row expected to lead
    // the page also has the LOWEST id: only timestamp order can produce the
    // asserted page (an id-desc tiebreak alone would reverse it).
    const msNewest = await stories.create({
      title: 'Millisecond Newest',
      slug: 'millisecond-newest',
      communityId: msCommunity.id,
      createdBy: msAuthor.id,
      tags: ['MsPrecision'],
    });
    const msMiddle = await stories.create({
      title: 'Millisecond Middle',
      slug: 'millisecond-middle',
      communityId: msCommunity.id,
      createdBy: msAuthor.id,
      tags: ['MsPrecision'],
    });
    const msOldest = await stories.create({
      title: 'Millisecond Oldest',
      slug: 'millisecond-oldest',
      communityId: msCommunity.id,
      createdBy: msAuthor.id,
      tags: ['MsPrecision'],
    });
    // Adjacent rows differ by 1-2 ms — every pairwise gap is below one
    // second, so a seconds-precision backend ties all three rows.
    const msRoundTripInstant = new Date('2026-08-01T00:00:00.900Z');
    const msBase = msRoundTripInstant.getTime();
    await (database as any)
      .update(dialectTables.stories)
      .set({ createdAt: new Date(msBase + 2) })
      .where(eq(dialectTables.stories.id, msNewest.id));
    await (database as any)
      .update(dialectTables.stories)
      .set({ createdAt: new Date(msBase + 1) })
      .where(eq(dialectTables.stories.id, msMiddle.id));
    // The oldest row doubles as the round-trip probe: a Date with a non-zero
    // millisecond component must come back as the same instant, not truncated
    // to whole seconds (SQLite's pre-#192 storage) or microseconds.
    await (database as any)
      .update(dialectTables.stories)
      .set({ createdAt: msRoundTripInstant })
      .where(eq(dialectTables.stories.id, msOldest.id));

    const expectedMsOrder = [msNewest.id, msMiddle.id, msOldest.id];
    const msPage = await stories.findMany(
      { communityId: msCommunity.id },
      { page: 1, limit: 10 }
    );
    assert.equal(msPage.total, 3);
    assert.deepEqual(
      msPage.data.map((story) => story.id),
      expectedMsOrder,
      'rows 1-2 ms apart must order newest-first by createdAt, not by id'
    );
    assert.equal(
      msPage.data[2].createdAt.getTime(),
      msRoundTripInstant.getTime(),
      'a Date with millisecond components must round-trip exactly'
    );
    // The tag-filtered keyset scan must separate the same rows identically:
    // its cursor carries createdAt exactly as stored on both backends.
    const msTagged = await stories.findMany(
      { communityId: msCommunity.id, tags: ['msprecision'] },
      { page: 1, limit: 10 }
    );
    assert.equal(msTagged.total, 3);
    assert.deepEqual(
      msTagged.data.map((story) => story.id),
      expectedMsOrder,
      'the keyset scan must order 1-2 ms rows newest-first on both backends'
    );
    const expectedMsInstants = [msBase + 2, msBase + 1, msBase];
    for (const [index, story] of msTagged.data.entries()) {
      assert.equal(
        story.createdAt.getTime(),
        expectedMsInstants[index],
        `keyset row ${index} must keep its millisecond instant`
      );
    }

    // PostgreSQL narrows storage to timestamp(3): sub-millisecond offsets
    // round to the nearest millisecond (down from 0.4 ms, up from 0.6 ms), so
    // the backend no longer holds a precision SQLite cannot express. SQLite
    // integer storage has no sub-millisecond values to round.
    if (dialectOf(database) === 'postgresql') {
      await (database as any).execute(sql`
        UPDATE stories
        SET created_at = timestamp '2026-02-01 00:00:00.0004'
        WHERE id = ${msOldest.id}
      `);
      const roundedDown = await stories.findById(msOldest.id);
      assert.equal(
        roundedDown?.createdAt.getTime(),
        Date.UTC(2026, 1, 1, 0, 0, 0, 0),
        'timestamp(3) must round a 0.4 ms offset down to the same millisecond'
      );
      await (database as any).execute(sql`
        UPDATE stories
        SET created_at = timestamp '2026-02-01 00:00:00.0006'
        WHERE id = ${msOldest.id}
      `);
      const roundedUp = await stories.findById(msOldest.id);
      assert.equal(
        roundedUp?.createdAt.getTime(),
        Date.UTC(2026, 1, 1, 0, 0, 0, 1),
        'timestamp(3) must round a 0.6 ms offset up to the next millisecond'
      );

      // Tie rounding: the timestamp typmod coercion rounds ties HALF UP on
      // the int64-microsecond builds PostgreSQL ships — .0005 rounds UP to
      // .001 (verified empirically on postgres 13; the pre-#192 review
      // claimed half-to-even rint, which this probe disproves). The .0015
      // probe (→ .002) is consistent with both rules; only the .0005 probe
      // distinguishes them, which is why it is asserted explicitly.
      await (database as any).execute(sql`
        UPDATE stories
        SET created_at = timestamp '2026-02-01 00:00:00.0005'
        WHERE id = ${msOldest.id}
      `);
      const tieRoundedUp = await stories.findById(msOldest.id);
      assert.equal(
        tieRoundedUp?.createdAt.getTime(),
        Date.UTC(2026, 1, 1, 0, 0, 0, 1),
        'timestamp(3) must round the 0.5 ms tie UP (half up, int64-µs build)'
      );
      await (database as any).execute(sql`
        UPDATE stories
        SET created_at = timestamp '2026-02-01 00:00:00.0015'
        WHERE id = ${msOldest.id}
      `);
      const secondTieRoundedUp = await stories.findById(msOldest.id);
      assert.equal(
        secondTieRoundedUp?.createdAt.getTime(),
        Date.UTC(2026, 1, 1, 0, 0, 0, 2),
        'timestamp(3) must round the 1.5 ms tie UP to .002'
      );

      // Narrowing manufactures exact ties from formerly distinct
      // microseconds: .0005 (the tie, rounds up) and .0006 both land on
      // .001. With msOldest left at .002 by the probes above, the page must
      // order the collapsed pair by the id tiebreak (id descending) —
      // deterministically, not by an unstable µs remnant.
      await (database as any).execute(sql`
        UPDATE stories
        SET created_at = timestamp '2026-02-01 00:00:00.0005'
        WHERE id = ${msNewest.id}
      `);
      await (database as any).execute(sql`
        UPDATE stories
        SET created_at = timestamp '2026-02-01 00:00:00.0006'
        WHERE id = ${msMiddle.id}
      `);
      const collapsedExpected = [msOldest.id, msMiddle.id, msNewest.id];
      const collapsedPage = await stories.findMany(
        { communityId: msCommunity.id },
        { page: 1, limit: 10 }
      );
      assert.deepEqual(
        collapsedPage.data.map((story) => story.id),
        collapsedExpected,
        'µs values collapsed to one ms must order by the id tiebreak'
      );
      const collapsedTagged = await stories.findMany(
        { communityId: msCommunity.id, tags: ['msprecision'] },
        { page: 1, limit: 10 }
      );
      assert.deepEqual(
        collapsedTagged.data.map((story) => story.id),
        collapsedExpected,
        'the keyset scan must order collapsed µs ties identically'
      );
    }

    // 14a. Restored multi-page lossless keyset check: 200 rows across four
    // DISTINCT millisecond instants with 50-row exact ties, paged through
    // the tag-filtered keyset scan with limit 50. The 128-row scan batch
    // ends inside the third tie bucket, so the cursor's equality arm
    // (createdAt = cursor AND id < cursorId) must carry the tie across
    // batches while the < arm separates the buckets. Concatenated pages must
    // equal the raw-SQL ORDER BY created_at DESC, id DESC order with no
    // duplicate and no gap — on both backends, which now share the storage
    // precision to express it (the pre-#192 case could run on PostgreSQL
    // only, because SQLite could not store sub-second instants).
    {
      const pagedCommunity = await communities.create({
        name: 'Millisecond Keyset Community',
      });
      const pagedAuthor = await users.create({
        email: 'ms-keyset@example.test',
        passwordHash: 'repository-contract-hash',
        firstName: 'Keyset',
        lastName: 'Milliseconds',
        communityId: pagedCommunity.id,
      });
      const pagedIds: number[] = [];
      for (let index = 0; index < 200; index += 1) {
        const created = await stories.create({
          title: `Ms Keyset ${index}`,
          slug: `ms-keyset-${index}`,
          communityId: pagedCommunity.id,
          createdBy: pagedAuthor.id,
          tags: ['MsKeyset'],
        });
        pagedIds.push(created.id);
      }
      // Four distinct instants 1 ms apart; bucket membership by id % 4
      // interleaves each tie bucket across the id range, so the expected
      // order is NOT plain id-descending — only createdAt ordering can
      // produce it. 200 consecutive autoincrement ids give exactly 50 per
      // bucket; the sanity count proves the fixture before relying on it.
      const bucketCounts = [0, 0, 0, 0];
      for (const id of pagedIds) bucketCounts[id % 4] += 1;
      assert.deepEqual(
        bucketCounts,
        [50, 50, 50, 50],
        'the 200 sequential ids must split evenly across the four ms buckets'
      );
      const bucketBase = Date.UTC(2026, 6, 1, 12, 0, 0, 0);
      for (let bucket = 0; bucket < 4; bucket += 1) {
        await (database as any)
          .update(dialectTables.stories)
          .set({ createdAt: new Date(bucketBase + bucket) })
          .where(
            and(
              eq(dialectTables.stories.communityId, pagedCommunity.id),
              sql`${dialectTables.stories.id} % 4 = ${bucket}`
            )
          );
      }
      // Raw-SQL oracle read straight from storage, bypassing the repository
      // and the query builder's ordering translation.
      const rawOrderQuery = sql`
        SELECT id FROM stories
        WHERE community_id = ${pagedCommunity.id}
        ORDER BY created_at DESC, id DESC
      `;
      const rawOrderResult =
        dialectOf(database) === 'postgresql'
          ? await (database as any).execute(rawOrderQuery)
          : await (database as any).all(rawOrderQuery);
      const rawOrderRows: any[] = Array.isArray(rawOrderResult)
        ? rawOrderResult
        : rawOrderResult.rows;
      const expectedPagedIds = rawOrderRows.map((row: any) => Number(row.id));
      assert.equal(expectedPagedIds.length, 200);
      assert.notDeepEqual(
        expectedPagedIds,
        [...expectedPagedIds].sort((left, right) => right - left),
        'the fixture must make createdAt ordering observable (not id order)'
      );
      assert.equal(
        expectedPagedIds[127] % 4,
        expectedPagedIds[128] % 4,
        'the 128-row scan batch boundary must fall inside a ms tie bucket'
      );

      const pagedFirst = await stories.findMany(
        { communityId: pagedCommunity.id, tags: ['mskeyset'] },
        { page: 1, limit: 50 }
      );
      assert.equal(pagedFirst.total, 200);
      assert.equal(pagedFirst.totalPages, 4);
      const collectedPagedIds: number[] = [];
      for (let page = 1; page <= 4; page += 1) {
        const pageResult = await stories.findMany(
          { communityId: pagedCommunity.id, tags: ['mskeyset'] },
          { page, limit: 50 }
        );
        assert.equal(
          pageResult.total,
          200,
          `ms page ${page} must keep the total`
        );
        collectedPagedIds.push(...pageResult.data.map((story) => story.id));
      }
      assert.equal(
        new Set(collectedPagedIds).size,
        200,
        'ms pages must not repeat an id'
      );
      assert.deepEqual(
        new Set(collectedPagedIds),
        new Set(pagedIds),
        'the union of all ms pages must be exactly the 200 story ids'
      );
      assert.deepEqual(
        collectedPagedIds,
        expectedPagedIds,
        'ms pages must follow createdAt desc then id desc, matching the raw-SQL order'
      );
    }
  }

  // 15. Association metadata stays aligned with the deduped id: a repeated id
  // contributes its FIRST parallel-array entry (placeContexts / speakerRoles
  // index of the first occurrence), for both create and update, on both
  // backends. Read back through findByIdWithRelations, whose fields are
  // places[].culturalContext and speakers[].storyRole.
  const metadataCommunity = await communities.create({
    name: 'Association Metadata Community',
  });
  const metadataAuthor = await users.create({
    email: 'association-metadata@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Association',
    lastName: 'Metadata',
    communityId: metadataCommunity.id,
  });
  const metadataPlaceA = await places.create({
    name: 'Metadata Place A',
    communityId: metadataCommunity.id,
    latitude: -2.5,
    longitude: -48.5,
  });
  const metadataPlaceB = await places.create({
    name: 'Metadata Place B',
    communityId: metadataCommunity.id,
    latitude: -2.6,
    longitude: -48.6,
  });
  const metadataSpeakerS = await speakers.create({
    name: 'Metadata Speaker S',
    communityId: metadataCommunity.id,
  });
  const metadataSpeakerT = await speakers.create({
    name: 'Metadata Speaker T',
    communityId: metadataCommunity.id,
  });
  const assertMetadataAlignment = (
    story: any,
    placeContexts: string[],
    speakerRoles: string[],
    label: string
  ): void => {
    assert.deepEqual(
      story.places.map((place: any) => place.id),
      [metadataPlaceA.id, metadataPlaceB.id],
      `${label} must store exactly the two distinct places, first-seen order`
    );
    assert.equal(
      story.places[0].culturalContext,
      placeContexts[0],
      `${label} must keep place A's first-occurrence context`
    );
    assert.equal(
      story.places[1].culturalContext,
      placeContexts[1],
      `${label} must keep place B's first-occurrence context`
    );
    assert.deepEqual(
      story.speakers.map((speaker: any) => speaker.id),
      [metadataSpeakerS.id, metadataSpeakerT.id],
      `${label} must store exactly the two distinct speakers, first-seen order`
    );
    assert.equal(
      story.speakers[0].storyRole,
      speakerRoles[0],
      `${label} must keep speaker S's first-occurrence role`
    );
    assert.equal(
      story.speakers[1].storyRole,
      speakerRoles[1],
      `${label} must keep speaker T's first-occurrence role`
    );
  };
  const metadataStory = await stories.create({
    title: 'Association Metadata Story',
    slug: 'association-metadata-story',
    communityId: metadataCommunity.id,
    createdBy: metadataAuthor.id,
    placeIds: [metadataPlaceA.id, metadataPlaceA.id, metadataPlaceB.id],
    placeContexts: ['A original', 'A duplicate', 'B original'],
    speakerIds: [metadataSpeakerS.id, metadataSpeakerS.id, metadataSpeakerT.id],
    speakerRoles: ['S original', 'S duplicate', 'T original'],
  });
  const metadataCreated = await stories.findByIdWithRelations(metadataStory.id);
  assert.ok(metadataCreated, 'the association-metadata story must load');
  assertMetadataAlignment(
    metadataCreated,
    ['A original', 'B original'],
    ['S original', 'T original'],
    'stories.create'
  );
  const metadataUpdated = await stories.update(metadataStory.id, {
    placeIds: [metadataPlaceA.id, metadataPlaceA.id, metadataPlaceB.id],
    placeContexts: [
      'A original update',
      'A duplicate update',
      'B original update',
    ],
    speakerIds: [metadataSpeakerS.id, metadataSpeakerS.id, metadataSpeakerT.id],
    speakerRoles: [
      'S original update',
      'S duplicate update',
      'T original update',
    ],
  });
  assert.ok(metadataUpdated, 'stories.update must return the metadata story');
  assertMetadataAlignment(
    metadataUpdated,
    ['A original update', 'B original update'],
    ['S original update', 'T original update'],
    'stories.update'
  );
  const metadataReread = await stories.findByIdWithRelations(metadataStory.id);
  assert.ok(metadataReread, 'the metadata story must reload after update');
  assertMetadataAlignment(
    metadataReread,
    ['A original update', 'B original update'],
    ['S original update', 'T original update'],
    'findByIdWithRelations after stories.update'
  );

  // 16. #186: composite (community_id, id) tenant foreign keys make a
  // cross-community reference a DATABASE error on both backends, while the
  // same-community versions are accepted. Raw inserts bypass the
  // repositories' application-level validation on purpose: these assertions
  // prove the constraint itself, not the service guard.
  const tenantFkCommunity = await communities.create({
    name: 'Composite Tenant FK Community',
  });
  const tenantFkOtherCommunity = await communities.create({
    name: 'Composite Tenant FK Other Community',
  });
  const tenantFkAuthor = await users.create({
    email: 'composite-tenant-fk@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Composite',
    lastName: 'TenantFk',
    communityId: tenantFkCommunity.id,
  });
  const tenantFkPlaceAlpha = await places.create({
    name: 'Tenant FK Place Alpha',
    communityId: tenantFkCommunity.id,
    latitude: -3.1,
    longitude: -60.1,
  });
  const tenantFkPlaceBeta = await places.create({
    name: 'Tenant FK Place Beta',
    communityId: tenantFkCommunity.id,
    latitude: -3.2,
    longitude: -60.2,
  });
  const tenantFkForeignPlace = await places.create({
    name: 'Tenant FK Foreign Place',
    communityId: tenantFkOtherCommunity.id,
    latitude: -3.3,
    longitude: -60.3,
  });
  const tenantFkSpeaker = await speakers.create({
    name: 'Tenant FK Speaker',
    communityId: tenantFkCommunity.id,
  });
  const tenantFkForeignSpeaker = await speakers.create({
    name: 'Tenant FK Foreign Speaker',
    communityId: tenantFkOtherCommunity.id,
  });
  const tenantFkStory = await stories.create({
    title: 'Tenant FK Story',
    slug: 'tenant-fk-story',
    communityId: tenantFkCommunity.id,
    createdBy: tenantFkAuthor.id,
    placeIds: [tenantFkPlaceAlpha.id],
    speakerIds: [tenantFkSpeaker.id],
  });

  // Repository-written join rows carry the story's community (the #186
  // migration's backfill semantics hold for new writes too).
  const tenantFkEdges = await (database as any)
    .select()
    .from(dialectTables.storyPlaces)
    .where(eq(dialectTables.storyPlaces.storyId, tenantFkStory.id));
  assert.equal(tenantFkEdges.length, 1);
  assert.equal(
    tenantFkEdges[0].communityId,
    tenantFkCommunity.id,
    'story_places join rows must carry the story community'
  );
  const tenantFkVoices = await (database as any)
    .select()
    .from(dialectTables.storySpeakers)
    .where(eq(dialectTables.storySpeakers.storyId, tenantFkStory.id));
  assert.equal(tenantFkVoices.length, 1);
  assert.equal(
    tenantFkVoices[0].communityId,
    tenantFkCommunity.id,
    'story_speakers join rows must carry the story community'
  );

  // story_places: a story of one community cannot link a place of another
  // community, whether the join row claims the story's community or the
  // place's.
  await assert.rejects(
    (database as any).insert(dialectTables.storyPlaces).values({
      communityId: tenantFkCommunity.id,
      storyId: tenantFkStory.id,
      placeId: tenantFkForeignPlace.id,
    }),
    undefined,
    'the composite tenant FK must reject a story_places edge to another community place'
  );
  await assert.rejects(
    (database as any).insert(dialectTables.storyPlaces).values({
      communityId: tenantFkOtherCommunity.id,
      storyId: tenantFkStory.id,
      placeId: tenantFkForeignPlace.id,
    }),
    undefined,
    'the composite tenant FK must reject a story_places row claiming another community'
  );
  await (database as any).insert(dialectTables.storyPlaces).values({
    communityId: tenantFkCommunity.id,
    storyId: tenantFkStory.id,
    placeId: tenantFkPlaceBeta.id,
  });

  // story_speakers: same contract on the speaker side.
  await assert.rejects(
    (database as any).insert(dialectTables.storySpeakers).values({
      communityId: tenantFkCommunity.id,
      storyId: tenantFkStory.id,
      speakerId: tenantFkForeignSpeaker.id,
    }),
    undefined,
    'the composite tenant FK must reject a story_speakers edge to another community speaker'
  );
  const tenantFkSecondSpeaker = await speakers.create({
    name: 'Tenant FK Second Speaker',
    communityId: tenantFkCommunity.id,
  });
  await (database as any).insert(dialectTables.storySpeakers).values({
    communityId: tenantFkCommunity.id,
    storyId: tenantFkStory.id,
    speakerId: tenantFkSecondSpeaker.id,
  });

  // stories: interview metadata cannot reference another community's place
  // or speaker; same-community references are accepted.
  await assert.rejects(
    (database as any).insert(dialectTables.stories).values({
      title: 'Cross-community interview story',
      slug: 'cross-community-interview-story',
      communityId: tenantFkCommunity.id,
      createdBy: tenantFkAuthor.id,
      interviewLocationId: tenantFkForeignPlace.id,
    }),
    undefined,
    'the composite tenant FK must reject an interview location of another community'
  );
  await assert.rejects(
    (database as any).insert(dialectTables.stories).values({
      title: 'Cross-community interviewer story',
      slug: 'cross-community-interviewer-story',
      communityId: tenantFkCommunity.id,
      createdBy: tenantFkAuthor.id,
      interviewerId: tenantFkForeignSpeaker.id,
    }),
    undefined,
    'the composite tenant FK must reject an interviewer of another community'
  );
  const tenantFkInterviewStory = await (database as any)
    .insert(dialectTables.stories)
    .values({
      title: 'Same-community interview story',
      slug: 'same-community-interview-story',
      communityId: tenantFkCommunity.id,
      createdBy: tenantFkAuthor.id,
      interviewLocationId: tenantFkPlaceBeta.id,
      interviewerId: tenantFkSpeaker.id,
    })
    .returning();
  assert.equal(tenantFkInterviewStory.length, 1);

  // community_media: branding cannot bind another community's file.
  const tenantFkFileId = crypto.randomUUID();
  await (database as any).insert(dialectTables.files).values({
    id: tenantFkFileId,
    filename: 'tenant-fk-branding.png',
    originalName: 'tenant-fk-branding.png',
    path: `contract/communities/${tenantFkCommunity.id}/${tenantFkFileId}.png`,
    url: `https://example.test/${tenantFkFileId}`,
    mimeType: 'image/png',
    size: 3,
    communityId: tenantFkCommunity.id,
    uploadedBy: tenantFkAuthor.id,
    // PostgreSQL deliberately has no database default for these columns;
    // supply the same instant SQLite's JS default would.
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const { communityMediaPg, communityMediaSqlite } =
    await import('../src/db/schema/sessions.js');
  const tenantFkMedia =
    dialectOf(database) === 'postgresql'
      ? communityMediaPg
      : communityMediaSqlite;
  await assert.rejects(
    (database as any).insert(tenantFkMedia).values({
      fileId: tenantFkFileId,
      communityId: tenantFkOtherCommunity.id,
      kind: 'branding',
    }),
    undefined,
    'the composite tenant FK must reject a community_media binding to another community file'
  );
  await (database as any).insert(tenantFkMedia).values({
    fileId: tenantFkFileId,
    communityId: tenantFkCommunity.id,
    kind: 'branding',
  });

  // #189: duplicate story edges are allowed at the table level to retain
  // source multiplicity, while frozen V1 repositories remain idempotent.
  await (database as any).insert(dialectTables.storyPlaces).values({
    communityId: tenantFkCommunity.id,
    storyId: tenantFkStory.id,
    placeId: tenantFkPlaceAlpha.id,
    culturalContext: 'second visit',
    sortOrder: 1,
  });
  const duplicatePlaceEdges = await (database as any)
    .select()
    .from(dialectTables.storyPlaces)
    .where(
      and(
        eq(dialectTables.storyPlaces.storyId, tenantFkStory.id),
        eq(dialectTables.storyPlaces.placeId, tenantFkPlaceAlpha.id)
      )
    );
  assert.equal(
    duplicatePlaceEdges.length,
    2,
    'story_places must store duplicate (story_id, place_id) edges at the table level'
  );

  await (database as any).insert(dialectTables.storySpeakers).values({
    communityId: tenantFkCommunity.id,
    storyId: tenantFkStory.id,
    speakerId: tenantFkSpeaker.id,
    storyRole: 'translator',
    sortOrder: 1,
  });
  const duplicateSpeakerEdges = await (database as any)
    .select()
    .from(dialectTables.storySpeakers)
    .where(
      and(
        eq(dialectTables.storySpeakers.storyId, tenantFkStory.id),
        eq(dialectTables.storySpeakers.speakerId, tenantFkSpeaker.id)
      )
    );
  assert.equal(
    duplicateSpeakerEdges.length,
    2,
    'story_speakers must store duplicate (story_id, speaker_id) edges at the table level'
  );

  const idempotentPlace = await places.create({
    name: 'Idempotent Edge Place',
    communityId: tenantFkCommunity.id,
    latitude: -3.4,
    longitude: -60.4,
  });
  await places.addStoryPlaceAssociation(tenantFkStory.id, idempotentPlace.id);
  await places.addStoryPlaceAssociation(tenantFkStory.id, idempotentPlace.id);
  const v1PlaceEdges = await (database as any)
    .select()
    .from(dialectTables.storyPlaces)
    .where(
      and(
        eq(dialectTables.storyPlaces.storyId, tenantFkStory.id),
        eq(dialectTables.storyPlaces.placeId, idempotentPlace.id)
      )
    );
  assert.equal(
    v1PlaceEdges.length,
    1,
    'V1 PlaceRepository.addStoryPlaceAssociation must remain idempotent'
  );

  const v1DedupStory = await stories.create({
    title: 'V1 Dedup Edge Story',
    slug: 'v1-dedup-edge-story',
    communityId: tenantFkCommunity.id,
    createdBy: tenantFkAuthor.id,
    placeIds: [tenantFkPlaceAlpha.id, tenantFkPlaceAlpha.id],
    speakerIds: [tenantFkSpeaker.id, tenantFkSpeaker.id],
  });
  const v1DedupPlaces = await (database as any)
    .select()
    .from(dialectTables.storyPlaces)
    .where(eq(dialectTables.storyPlaces.storyId, v1DedupStory.id));
  const v1DedupSpeakers = await (database as any)
    .select()
    .from(dialectTables.storySpeakers)
    .where(eq(dialectTables.storySpeakers.storyId, v1DedupStory.id));
  assert.equal(v1DedupPlaces.length, 1);
  assert.equal(v1DedupSpeakers.length, 1);

  // #189: additive §6.5 speaker fields + composite birthplace_id tenant FK.
  await assert.rejects(
    (database as any).insert(dialectTables.speakers).values({
      name: 'Cross-community birthplace speaker',
      communityId: tenantFkCommunity.id,
      birthplaceId: tenantFkForeignPlace.id,
    }),
    undefined,
    'the composite tenant FK must reject a speaker birthplace_id of another community'
  );
  const [speakerWithV2Fields] = await (database as any)
    .insert(dialectTables.speakers)
    .values({
      name: 'Same-community birthplace speaker',
      communityId: tenantFkCommunity.id,
      birthDate: '1952-07-19',
      birthplaceId: tenantFkPlaceAlpha.id,
      affiliation: 'River Council',
    })
    .returning();
  assert.equal(speakerWithV2Fields.birthDate, '1952-07-19');
  assert.equal(speakerWithV2Fields.birthplaceId, tenantFkPlaceAlpha.id);
  assert.equal(speakerWithV2Fields.affiliation, 'River Council');
  // Export quotas count failed reservations on every database dialect. Test
  // each quota independently, then prove a reclaimed writer stays retryable.
  const { CommunityExportRepository } =
    await import('../src/repositories/community-export.repository.js');
  const exports = new CommunityExportRepository(database as any);
  const exportNow = Date.now();
  for (const [index, limits] of [
    { maxPerCommunity: 1, maxPerAccount: 2 },
    { maxPerCommunity: 2, maxPerAccount: 1 },
  ].entries()) {
    const nowMs = exportNow + index * 7200000;
    const reserve = (jobId: string) =>
      exports.reserveExportJob({
        jobId,
        communityId: tenantFkCommunity.id,
        requestedBy: tenantFkAuthor.id,
        manifestStorageKey: `communities/${tenantFkCommunity.id}/exports/${jobId}/manifest.json`,
        zipStorageKey: `communities/${tenantFkCommunity.id}/exports/${jobId}/media.zip`,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + 900000,
        windowStartMs: nowMs - 3600000,
        windowMs: 3600000,
        ...limits,
        now: new Date(nowMs),
      });
    const jobId = crypto.randomUUID();
    assert.equal((await reserve(jobId)).status, 'reserved');
    const claim1 = await exports.claimJobForCleanup({
      jobId,
      status: 'generating',
      nowMs: nowMs + 300001,
      staleBeforeMs: nowMs + 1,
    });
    assert.equal(claim1?.status, 'failed');
    assert.equal(claim1?.completedAt, null);
    const markUnacked = await exports.markJobCleanedUp({
      jobId,
      nextStatus: 'failed',
      expectedCompletedAt: claim1!.completedAt,
      cleanedUpAtMs: nowMs + 300001,
      clearUploadId: true,
    });
    assert.deepEqual(markUnacked, { updated: true, markedCleaned: false });
    assert.equal(
      (await exports.findJobById(jobId))?.cleanedUpAt,
      null,
      'an unacknowledged writer must remain retryable'
    );
    assert.equal(
      await exports.failExportJob({
        jobId,
        communityId: tenantFkCommunity.id,
        requestedBy: tenantFkAuthor.id,
        cleanedUpAtMs: null,
        clearUploadId: true,
        now: new Date(nowMs + 300002),
      }),
      true
    );
    assert.equal(
      await exports.failExportJob({
        jobId,
        communityId: tenantFkCommunity.id,
        requestedBy: tenantFkAuthor.id,
        cleanedUpAtMs: null,
        clearUploadId: true,
        now: new Date(nowMs + 300002),
      }),
      false,
      'completedAt failure acknowledgement must transition strictly once'
    );
    const staleMark = await exports.markJobCleanedUp({
      jobId,
      nextStatus: 'failed',
      expectedCompletedAt: claim1!.completedAt,
      cleanedUpAtMs: nowMs + 300002,
      clearUploadId: true,
    });
    assert.deepEqual(
      staleMark,
      { updated: false, markedCleaned: false },
      'a stale sweep must not mark cleaned after the writer acknowledged failure'
    );
    assert.equal((await exports.findJobById(jobId))?.cleanedUpAt, null);

    const claim2 = await exports.claimJobForCleanup({
      jobId,
      status: 'failed',
      nowMs: nowMs + 300003,
      staleBeforeMs: nowMs + 3,
    });
    assert.equal(claim2?.status, 'failed');
    assert.equal(claim2?.completedAt, nowMs + 300002);
    const finalMark = await exports.markJobCleanedUp({
      jobId,
      nextStatus: 'failed',
      expectedCompletedAt: claim2!.completedAt,
      cleanedUpAtMs: nowMs + 300003,
      clearUploadId: true,
    });
    assert.deepEqual(finalMark, { updated: true, markedCleaned: true });
    assert.equal(
      (await exports.findJobById(jobId))?.cleanedUpAt,
      nowMs + 300003
    );
    assert.equal((await reserve(crypto.randomUUID())).status, 'rate_limited');
  }
  await (database as any)
    .update(dialectTables.communities)
    .set({ description: '中'.repeat(20000) })
    .where(eq(dialectTables.communities.id, tenantFkCommunity.id));
  await assert.rejects(
    exports.readCommunityExportSnapshot(tenantFkCommunity.id, {
      maxBytes: 40000,
    }),
    (error: unknown) =>
      (error as { limitName?: string }).limitName === 'maxManifestBytes'
  );
  assert.ok(
    await exports.readCommunityExportSnapshot(tenantFkCommunity.id, {
      maxBytes: 64 * 1024 * 1024,
    })
  );

  // 17. #326: the unreferenced-file sweep keeps a files row that an open
  // import preview names by UUID in its normalized rows — a reference that
  // has no relation row — and keeps the bytes of a row it removes while
  // another files row still resolves to the same stored object, under
  // storage_key or the legacy path. Both holds are query semantics each
  // backend spells differently (jsonb containment and a FOR UPDATE
  // transaction; json_each and a synchronous transaction), so both prove them.
  const { inArray } = await import('drizzle-orm');
  const { MediaCleanupCoordinator } =
    await import('../src/services/media-cleanup.service.js');
  const sweepCommunity = await communities.create({
    name: 'Unreferenced File Sweep Community',
  });
  const sweepAt = new Date('2026-05-01T00:00:00.000Z');
  const sweepIds = {
    source: crypto.randomUUID(),
    named: crypto.randomUUID(),
    staleDuplicate: crypto.randomUUID(),
    attached: crypto.randomUUID(),
    stale: crypto.randomUUID(),
  };
  const sweepKeys = {
    named: `communities/${sweepCommunity.id}/media/named`,
    stale: `communities/${sweepCommunity.id}/media/stale`,
    // One stored object behind two files rows; the attached one is a legacy
    // row that resolves to it through `path` alone.
    shared: `communities/${sweepCommunity.id}/media/shared-object`,
  };
  const sweepSourceKey = `communities/${sweepCommunity.id}/imports/${sweepIds.source}`;
  const insertSweepFile = async (
    id: string,
    values: {
      path: string;
      storageKey: string | null;
      mimeType?: string;
      isActive?: boolean;
    }
  ) => {
    await (database as any).insert(dialectTables.files).values({
      id,
      filename: id,
      originalName: `${id}.png`,
      url: `/v2/media/${id}`,
      mimeType: 'image/png',
      size: 3,
      communityId: sweepCommunity.id,
      uploadedBy: null,
      isActive: true,
      // PostgreSQL deliberately has no database default for the timestamps.
      createdAt: sweepAt,
      updatedAt: sweepAt,
      ...values,
    });
  };
  await insertSweepFile(sweepIds.source, {
    path: sweepSourceKey,
    storageKey: sweepSourceKey,
    mimeType: 'text/csv',
    isActive: false,
  });
  await insertSweepFile(sweepIds.named, {
    path: sweepKeys.named,
    storageKey: sweepKeys.named,
  });
  await insertSweepFile(sweepIds.staleDuplicate, {
    path: sweepKeys.shared,
    storageKey: sweepKeys.shared,
  });
  await insertSweepFile(sweepIds.attached, {
    path: sweepKeys.shared,
    storageKey: null,
  });
  await insertSweepFile(sweepIds.stale, {
    path: sweepKeys.stale,
    storageKey: sweepKeys.stale,
  });
  await (database as any).insert(dialectTables.attachments).values({
    communityId: sweepCommunity.id,
    fileId: sweepIds.attached,
    ownerType: 'story',
    ownerId: tenantFkStory.id,
    role: 'story_media',
    ordinal: 0,
    createdAt: sweepAt,
  });
  // An open preview whose media cell names an upload by UUID without the
  // preview listing it as staged media.
  await (database as any).insert(dialectTables.importManifests).values({
    communityId: sweepCommunity.id,
    kind: 'places',
    status: 'previewed',
    createdBy: null,
    sourceFileName: 'rows.csv',
    sourceFileId: sweepIds.source,
    mappings: {},
    normalizedRows: {
      kind: 'places',
      rows: [
        {
          rowNumber: 1,
          name: 'Named Place',
          normalizedName: 'named place',
          attachments: [
            {
              fileId: sweepIds.named,
              role: 'place_photo',
              ordinal: 0,
              stagedByManifest: false,
            },
          ],
        },
      ],
    },
    rowCount: 1,
    rowErrors: [],
    stagedFileIds: [],
    resultSummary: null,
    committedAt: null,
    createdAt: sweepAt.getTime(),
  });
  const deletedBytes: string[] = [];
  const sweep = new MediaCleanupCoordinator(
    database as any,
    {
      read: async () => null,
      delete: async (key: string) => {
        deletedBytes.push(key);
      },
    } as any
  );
  const sweepFileIds = Object.values(sweepIds);
  const sweepOlderThan = new Date('2026-05-02T00:00:00.000Z');
  const sweepRemaining = async () =>
    (
      await (database as any)
        .select({ id: dialectTables.files.id })
        .from(dialectTables.files)
        .where(inArray(dialectTables.files.id, sweepFileIds))
    )
      .map((row: any) => row.id)
      .sort();

  // Only the upload nothing holds goes, with its bytes. The named upload
  // keeps its row; the shared object keeps its bytes for the attached row.
  assert.deepEqual(
    await sweep.sweepUnreferencedFiles({
      fileIds: sweepFileIds,
      olderThan: sweepOlderThan,
    }),
    { deletedCount: 1, failedCount: 0 },
    'the sweep must delete exactly the unheld upload and its bytes'
  );
  assert.deepEqual(
    await sweepRemaining(),
    [sweepIds.attached, sweepIds.named, sweepIds.source].sort(),
    'the preview-named upload, the attached row and the source CSV must stay'
  );
  assert.deepEqual(deletedBytes, [sweepKeys.stale]);

  // The preview closes without committing: its hold ends with it.
  await (database as any)
    .update(dialectTables.importManifests)
    .set({ status: 'discarded' })
    .where(eq(dialectTables.importManifests.sourceFileId, sweepIds.source));
  assert.deepEqual(
    await sweep.sweepUnreferencedFiles({
      fileIds: sweepFileIds,
      olderThan: sweepOlderThan,
    }),
    { deletedCount: 1, failedCount: 0 },
    'a closed preview no longer holds its named upload'
  );
  assert.deepEqual(
    await sweepRemaining(),
    [sweepIds.attached, sweepIds.source].sort()
  );
  assert.deepEqual(deletedBytes, [sweepKeys.stale, sweepKeys.named]);

  // The attached row is the last one resolving to the shared object: once its
  // relation is gone the sweep removes it and takes the bytes.
  await (database as any)
    .delete(dialectTables.attachments)
    .where(eq(dialectTables.attachments.fileId, sweepIds.attached));
  assert.deepEqual(
    await sweep.sweepUnreferencedFiles({
      fileIds: sweepFileIds,
      olderThan: sweepOlderThan,
    }),
    { deletedCount: 1, failedCount: 0 },
    'the last row resolving to an object takes its bytes with it'
  );
  assert.deepEqual(await sweepRemaining(), [sweepIds.source]);
  assert.deepEqual(deletedBytes, [
    sweepKeys.stale,
    sweepKeys.named,
    sweepKeys.shared,
  ]);

  // 18. #326: the write that opens a preview finds every existing file its
  // rows name by UUID still in place. A preview resolves those files before
  // it persists its rows, and the sweep above may take an unattached one in
  // between; persisted on a file that is gone, the preview would open on a
  // reference nothing can resolve. PostgreSQL re-checks under a FOR UPDATE
  // lock on the named rows and SQLite inside its synchronous transaction, so
  // both must reach the same outcome here: refused, and nothing written.
  const { ImportsRepository } =
    await import('../src/repositories/imports.repository.js');
  const namedCommunity = await communities.create({
    name: 'Named File Preview Community',
  });
  const namedEditor = await users.create({
    email: 'named-preview@example.test',
    passwordHash: 'repository-contract-hash',
    firstName: 'Named',
    lastName: 'Editor',
    role: 'editor',
    communityId: namedCommunity.id,
  });
  const previewAt = new Date('2026-05-03T00:00:00.000Z');
  const previewOlderThan = new Date('2026-05-04T00:00:00.000Z');
  const previewIds = {
    source: crypto.randomUUID(),
    named: crypto.randomUUID(),
    declared: crypto.randomUUID(),
    inactive: crypto.randomUUID(),
    kept: crypto.randomUUID(),
  };
  const previewFileKey = (id: string) =>
    `communities/${namedCommunity.id}/media/${id}`;
  const insertPreviewFile = async (
    id: string,
    values: { isActive?: boolean; checksum?: string } = {}
  ) => {
    await (database as any).insert(dialectTables.files).values({
      id,
      filename: id,
      originalName: `${id}.png`,
      path: previewFileKey(id),
      storageKey: previewFileKey(id),
      url: `/v2/media/${id}`,
      mimeType: 'image/png',
      size: 3,
      byteSize: 3,
      communityId: namedCommunity.id,
      uploadedBy: namedEditor.id,
      isActive: true,
      // PostgreSQL deliberately has no database default for the timestamps.
      createdAt: previewAt,
      updatedAt: previewAt,
      ...values,
    });
  };
  await insertPreviewFile(previewIds.named);
  // Adoptable as declared staged media: checksummed, the editor's own, and
  // attached to nothing.
  await insertPreviewFile(previewIds.declared, {
    checksum: 'preview-declared-checksum',
  });
  await insertPreviewFile(previewIds.inactive, { isActive: false });
  await insertPreviewFile(previewIds.kept);
  const previewRows = (fileId: string): StoredNormalizedImportData => ({
    kind: 'places',
    rows: [
      {
        rowNumber: 1,
        name: 'Named Place',
        normalizedName: 'named place',
        description: null,
        descriptionPlain: null,
        typeOfPlace: null,
        region: null,
        latitude: null,
        longitude: null,
        attachments: [
          {
            fileId,
            role: 'place_photo',
            ordinal: 0,
            stagedByManifest: false,
          },
        ],
      },
    ],
    relatedPlacesToCreate: [],
    relatedSpeakersToCreate: [],
    skippedDuplicates: 0,
    audienceCounts: null,
    validRowCount: 1,
    mediaCounts: { stagedCount: 0, existingCount: 1, totalRefs: 1 },
  });
  const previewInput = (
    namedFileId: string,
    extra: Partial<CreatePreviewManifestInput> = {}
  ): CreatePreviewManifestInput => ({
    communityId: namedCommunity.id,
    actorId: namedEditor.id,
    kind: 'places',
    sourceFileName: 'rows.csv',
    sourceFile: {
      id: previewIds.source,
      storageKey: `communities/${namedCommunity.id}/imports/${previewIds.source}`,
      originalName: 'rows.csv',
      mimeType: 'text/csv',
      byteSize: 3,
      checksum: 'preview-source-checksum',
    },
    stagedMediaFiles: [],
    mappings: {
      headerMappings: { name: 'name', photo: 'photo' },
      unmappedHeaders: [],
      duplicateStrategy: 'error',
    },
    normalizedRows: previewRows(namedFileId),
    rowCount: 1,
    rowErrors: [],
    stagedFileIds: [],
    now: previewAt,
    dailyLimitWindow: null,
    namedExistingFileIds: [namedFileId],
    ...extra,
  });
  /** Rows only a persisted preview writes: its source CSV row, its manifest and its audit entry. */
  const previewWrites = async () => ({
    sourceRows: (
      await (database as any)
        .select({ id: dialectTables.files.id })
        .from(dialectTables.files)
        .where(eq(dialectTables.files.id, previewIds.source))
    ).length,
    manifests: (
      await (database as any)
        .select({ id: dialectTables.importManifests.id })
        .from(dialectTables.importManifests)
        .where(
          eq(dialectTables.importManifests.sourceFileId, previewIds.source)
        )
    ).length,
    audits: (
      await (database as any)
        .select({ id: dialectTables.auditEntries.id })
        .from(dialectTables.auditEntries)
        .where(
          and(
            eq(dialectTables.auditEntries.communityId, namedCommunity.id),
            eq(dialectTables.auditEntries.action, 'import.preview')
          )
        )
    ).length,
  });
  const imports = new ImportsRepository(database as any);
  const previewSweep = new MediaCleanupCoordinator(
    database as any,
    // Bytes only have to be deletable here.
    { read: async () => null, delete: async () => undefined } as any
  );
  const previewFileIsActive = async (fileId: string) =>
    (
      await (database as any)
        .select({ isActive: dialectTables.files.isActive })
        .from(dialectTables.files)
        .where(eq(dialectTables.files.id, fileId))
    )[0]?.isActive;

  // A declared upload without a checksum is held only when the caller bound
  // its stored object (`boundMediaFileIds`); the guard runs in SQL.
  const unchecksummedId = crypto.randomUUID();
  await insertPreviewFile(unchecksummedId);
  const actorGuard = {
    communityId: namedCommunity.id,
    actorId: namedEditor.id,
  };
  assert.equal(
    (await imports.findAdoptableStagedFiles(actorGuard, [unchecksummedId]))
      .size,
    0,
    'an upload without a checksum is not adoptable by default'
  );
  assert.equal(
    (
      await imports.findAdoptableStagedFiles(
        { ...actorGuard, unchecksummed: [unchecksummedId] },
        [unchecksummedId]
      )
    ).size,
    1,
    'a bound upload without a checksum is adoptable'
  );
  assert.equal(
    (
      await imports.findAdoptableStagedFiles(
        { ...actorGuard, unchecksummed: [previewIds.declared] },
        [unchecksummedId]
      )
    ).size,
    0,
    'a binding for another file does not let this one through'
  );

  // The sweep took the named upload after the preview resolved it and before
  // the write. The preview is refused; a declared upload of the same preview
  // is not held either, or nothing would ever release it.
  assert.deepEqual(
    await previewSweep.sweepUnreferencedFiles({
      fileIds: [previewIds.named],
      olderThan: previewOlderThan,
    }),
    { deletedCount: 1, failedCount: 0 },
    'the named upload is reclaimable while no preview names it'
  );
  assert.deepEqual(
    await imports.createPreviewManifest(
      previewInput(previewIds.named, {
        adoptedMediaFileIds: [previewIds.declared],
        stagedFileIds: [previewIds.declared],
      })
    ),
    { status: 'named_file_unavailable' },
    'a preview must not be written on an upload that was reclaimed'
  );
  assert.deepEqual(await previewWrites(), {
    sourceRows: 0,
    manifests: 0,
    audits: 0,
  });
  assert.equal(
    await previewFileIsActive(previewIds.declared),
    true,
    'the declared upload must stay the editor’s active staging upload'
  );

  // A named file that is still there but no longer active is as unusable.
  assert.deepEqual(
    await imports.createPreviewManifest(previewInput(previewIds.inactive)),
    { status: 'named_file_unavailable' },
    'a preview must not name an inactive file'
  );
  assert.deepEqual(await previewWrites(), {
    sourceRows: 0,
    manifests: 0,
    audits: 0,
  });

  // In place, the upload opens the preview, and the manifest then keeps it.
  const keptPreview = await imports.createPreviewManifest(
    previewInput(previewIds.kept)
  );
  assert.equal(keptPreview.status, 'created');
  assert.deepEqual(await previewWrites(), {
    sourceRows: 1,
    manifests: 1,
    audits: 1,
  });
  assert.deepEqual(
    await previewSweep.sweepUnreferencedFiles({
      fileIds: [previewIds.kept, previewIds.source],
      olderThan: previewOlderThan,
    }),
    { deletedCount: 0, failedCount: 0 },
    'an open preview keeps the upload it names by UUID'
  );
  assert.equal(await previewFileIsActive(previewIds.kept), true);

  // The preview closes without committing: its hold ends with it.
  await (database as any)
    .update(dialectTables.importManifests)
    .set({ status: 'discarded' })
    .where(eq(dialectTables.importManifests.sourceFileId, previewIds.source));
  assert.deepEqual(
    await previewSweep.sweepUnreferencedFiles({
      fileIds: [previewIds.kept, previewIds.source],
      olderThan: previewOlderThan,
    }),
    { deletedCount: 1, failedCount: 0 },
    'a closed preview no longer holds the upload it named'
  );
  assert.equal(await previewFileIsActive(previewIds.kept), undefined);

  // The hold itself takes a declared upload without a checksum only when the
  // caller says it bound it.
  const holdSourceId = crypto.randomUUID();
  const holdInput = (
    extra: Partial<CreatePreviewManifestInput>
  ): CreatePreviewManifestInput =>
    previewInput(unchecksummedId, {
      sourceFile: {
        id: holdSourceId,
        storageKey: `communities/${namedCommunity.id}/imports/${holdSourceId}`,
        originalName: 'rows.csv',
        mimeType: 'text/csv',
        byteSize: 3,
        checksum: 'preview-hold-checksum',
      },
      namedExistingFileIds: [],
      adoptedMediaFileIds: [unchecksummedId],
      stagedFileIds: [unchecksummedId],
      ...extra,
    });
  assert.deepEqual(
    await imports.createPreviewManifest(holdInput({})),
    { status: 'staged_media_unavailable' },
    'an unbound upload without a checksum must not be held'
  );
  assert.equal(await previewFileIsActive(unchecksummedId), true);
  const boundPreview = await imports.createPreviewManifest(
    holdInput({ boundMediaFileIds: [unchecksummedId] })
  );
  assert.equal(boundPreview.status, 'created');
  assert.equal(await previewFileIsActive(unchecksummedId), false);
}
