/**
 * What every role reads: stories, places, speakers and the map. What an
 * editor or an admin adds to it: the forms, the files and the delete.
 */
import { api, upload } from './api.js';
import {
  AUDIENCE,
  LIMIT,
  audienceLabel,
  badge,
  button,
  confirmDelete,
  day,
  el,
  facts,
  form,
  go,
  heading,
  joined,
  link,
  load,
  medium,
  notice,
  page,
  paged,
  picture,
  picker,
  rich,
  searchBox,
} from './dom.js';
import { isEditor, refreshCommunity, session } from './session.js';

const KIND = { stories: 'story', places: 'place', speakers: 'speaker' };
const labelled = (control, text) =>
  el('label', { class: 'inline', for: control.id }, text, control);
const back = (kind) => el('p', {}, link(`All ${kind}`, `/${kind}`));
const IMAGE = /^image\/(png|jpeg|webp|gif)$/;

async function remove(kind, id, name) {
  if (!confirmDelete(`${KIND[kind]} "${name}"`)) return;
  await api('DELETE', `/v2/${kind}/${id}`);
  go(`/${kind}`);
}

/** Edit and Delete; only an editor or an admin ever gets them. */
const editButtons = (kind, row) =>
  isEditor() &&
  el(
    'p',
    { class: 'actions' },
    button('Edit', () => go(`/${kind}/${row.id}/edit`)),
    button(
      `Delete ${KIND[kind]}`,
      () => remove(kind, row.id, row.name ?? row.title),
      'danger'
    )
  );

// ---- stories ---------------------------------------------------------------

const CATEGORIES = {
  place: 'Place',
  region: 'Region',
  typeOfPlace: 'Type of place',
  speaker: 'Speaker',
  topic: 'Topic',
  language: 'Language',
  affiliation: 'Speaker community',
};
const SORTS = [
  ['newest', 'Newest first'],
  ['title_asc', 'Title A to Z'],
  ['title_desc', 'Title Z to A'],
];

/** One page of stories: a search, the filters and the sort the API offers; `fixed` is a place or a speaker. */
export async function storyPage({
  offset,
  search = '',
  filters = [],
  sort = 'newest',
  ...fixed
}) {
  const query = new URLSearchParams({ limit: LIMIT, offset, ...fixed });
  if (search) query.set('search', search);
  if (sort !== 'newest') query.set('sort', sort);
  for (const [category, value] of filters)
    if (value !== '') query.set(category, value);
  const { data, meta } = await api('GET', `/v2/stories?${query}`);
  return { items: data.stories, hasNextPage: meta.hasNextPage };
}

export async function storiesView() {
  await refreshCommunity();
  const search = searchBox('story-search', 'A word of a title or a text', () =>
    list.reset()
  );
  const offered = session.community.filters.reduce(
    (by, option) => ((by[option.category] ??= []).push(option), by),
    {}
  );
  const filters = Object.keys(CATEGORIES)
    .filter((key) => offered[key])
    .map((key) => ({
      key,
      select: el(
        'select',
        { id: `filter-${key}`, onchange: () => list.reset() },
        el('option', { value: '' }, `Any ${CATEGORIES[key].toLowerCase()}`),
        offered[key].map((option) =>
          el('option', { value: JSON.stringify(option.value) }, option.label)
        )
      ),
    }));
  const sort = el(
    'select',
    { id: 'story-sort', onchange: () => list.reset() },
    SORTS.map(([value, label]) => el('option', { value }, label))
  );
  const list = paged(
    (offset) =>
      storyPage({
        offset,
        search: search.value.trim(),
        sort: sort.value,
        filters: filters.map(({ key, select }) => [
          key,
          select.value === '' ? '' : JSON.parse(select.value),
        ]),
      }),
    storyCard,
    'No story matches.'
  );
  return el(
    'section',
    {},
    heading(
      'Stories',
      isEditor() && button('New story', () => go('/stories/new'))
    ),
    el(
      'div',
      { class: 'toolbar' },
      labelled(search, 'Search'),
      labelled(sort, 'Sort')
    ),
    filters.length > 0 &&
      el(
        'details',
        { class: 'filters', open: matchMedia('(min-width: 700px)').matches },
        el('summary', {}, 'Filters'),
        el(
          'div',
          { class: 'toolbar' },
          filters.map(({ key, select }) => labelled(select, CATEGORIES[key]))
        )
      ),
    list.node
  );
}

function storyCard(story) {
  const photo = story.attachments.find((file) => IMAGE.test(file.mimeType));
  return el(
    'article',
    { class: 'card', 'data-story-id': story.id },
    photo && picture(photo.url),
    el('h2', {}, link(story.title, `/stories/${story.id}`)),
    el(
      'p',
      { class: 'badges' },
      badge(`Audience: ${audienceLabel(story.visibility)}`),
      badge(`Language: ${story.language}`),
      story.topic && badge(`Topic: ${story.topic}`),
      story.places.length === 0 && badge('No place yet')
    ),
    story.places.length > 0 &&
      el(
        'p',
        {},
        'Places: ',
        joined(
          story.places.map((place) => link(place.name, `/places/${place.id}`))
        )
      ),
    story.speakers.length > 0 &&
      el(
        'p',
        {},
        'Speakers: ',
        joined(
          story.speakers.map((speaker) =>
            link(speaker.name, `/speakers/${speaker.id}`)
          )
        )
      )
  );
}

export async function storyView(id) {
  const { data: story } = await api('GET', `/v2/stories/${id}`);
  return el(
    'article',
    {},
    back('stories'),
    el('h1', {}, story.title),
    el(
      'p',
      { class: 'badges' },
      badge(`Audience: ${audienceLabel(story.visibility)}`),
      badge(`Language: ${story.language}`),
      story.topic && badge(`Topic: ${story.topic}`)
    ),
    editButtons('stories', story),
    el('h2', {}, 'Text'),
    el('div', { class: 'text' }, rich(story.description ?? 'No text.')),
    facts([
      ['Language', story.language],
      ['Topic', story.topic],
      ['Interviewed on', day(story.dateInterviewed)],
      [
        'Interviewer',
        (story.interviewer &&
          link(story.interviewer.name, `/speakers/${story.interviewer.id}`)) ||
          '—',
      ],
      [
        'Interview place',
        // Without an id the caller may not open the place: its name only.
        (story.interviewLocation &&
          (story.interviewLocation.id
            ? link(
                story.interviewLocation.name,
                `/places/${story.interviewLocation.id}`
              )
            : story.interviewLocation.name)) ||
          '—',
      ],
    ]),
    el('h2', {}, 'Places'),
    story.places.length
      ? el(
          'ul',
          {},
          story.places.map((place) =>
            el('li', {}, link(place.name, `/places/${place.id}`))
          )
        )
      : el(
          'p',
          { class: 'muted' },
          'No place yet: this story is not on the map.'
        ),
    el('h2', {}, 'Speakers'),
    story.speakers.length
      ? el(
          'ul',
          { class: 'people' },
          story.speakers.map((speaker) =>
            el(
              'li',
              {},
              speaker.photo && picture(speaker.photo.url),
              link(speaker.name, `/speakers/${speaker.id}`)
            )
          )
        )
      : el('p', { class: 'muted' }, 'No speaker yet.'),
    story.attachments.length > 0 &&
      el(
        'section',
        {},
        el('h2', {}, 'Pictures, audio and video'),
        el(
          'div',
          { class: 'media' },
          story.attachments.map((file) =>
            el(
              'figure',
              {},
              medium(file),
              el('figcaption', {}, file.originalName)
            )
          )
        )
      )
  );
}

export async function storyForm(id) {
  const story = id ? (await api('GET', `/v2/stories/${id}`)).data : null;
  const places = picker({
    kind: 'place',
    label: 'Places of the story',
    multiple: true,
  });
  const speakers = picker({
    kind: 'speaker',
    label: 'Speakers of the story',
    multiple: true,
  });
  const where = picker({ kind: 'place', label: 'Interview place (optional)' });
  const by = picker({ kind: 'speaker', label: 'Interviewer (optional)' });
  for (const place of story?.places ?? []) places.set(place.id, place.name);
  for (const speaker of story?.speakers ?? [])
    speakers.set(speaker.id, speaker.name);
  if (story?.interviewLocation?.id)
    where.set(story.interviewLocation.id, story.interviewLocation.name);
  if (story?.interviewer) by.set(story.interviewer.id, story.interviewer.name);

  /** What the API has now; also right when a later request of a save fails. */
  const before = {
    places: String(places.value()),
    speakers: String(speakers.value()),
  };

  const save = async (v) => {
    nothingWaits();
    const fields = {
      title: v.title,
      description: v.description || null,
      visibility: v.visibility,
      topic: v.topic || null,
      interviewLocationId: where.value(),
      interviewerId: by.value(),
    };
    // Only when changed: a migrated story can have no language, or a time.
    if (v.language !== (story?.language ?? ''))
      fields.language = v.language || 'en';
    if (v.date !== (story?.dateInterviewed?.slice(0, 10) ?? ''))
      fields.dateInterviewed = v.date ? `${v.date}T00:00:00.000Z` : null;
    if (!story) {
      const { data } = await api('POST', '/v2/stories', {
        ...fields,
        placeIds: places.value(),
        speakerIds: speakers.value(),
      });
      return go(`/stories/${data.id}/edit`);
    }
    await api('PATCH', `/v2/stories/${story.id}`, fields);
    // Only when changed: writing the links again would drop repeated old ones.
    if (String(places.value()) !== before.places) {
      await api('PUT', `/v2/stories/${story.id}/places`, {
        placeIds: places.value(),
      });
      before.places = String(places.value());
    }
    if (String(speakers.value()) !== before.speakers)
      await api('PUT', `/v2/stories/${story.id}/speakers`, {
        speakerIds: speakers.value(),
      });
    notice('Saved.');
    return go();
  };

  return el(
    'section',
    {},
    back('stories'),
    el('h1', {}, story ? `Edit: ${story.title}` : 'New story'),
    form(
      [
        {
          name: 'title',
          label: 'Title',
          value: story?.title ?? '',
          required: true,
        },
        {
          name: 'visibility',
          label: 'Who may see this story',
          type: 'select',
          value: story?.visibility ?? 'editors',
          options: AUDIENCE,
        },
        {
          name: 'language',
          label: 'Language',
          value: story?.language ?? 'en',
          hint: 'Letters, digits, a hyphen or an underscore, for example en or pt-BR.',
        },
        { name: 'topic', label: 'Topic', value: story?.topic ?? '' },
        {
          name: 'date',
          label: 'Date interviewed',
          type: 'date',
          value: story?.dateInterviewed?.slice(0, 10) ?? '',
          hint: 'Saved as midnight UTC.',
        },
        {
          name: 'description',
          label: 'Text',
          type: 'textarea',
          rows: 8,
          value: story?.description ?? '',
          hint: 'Plain text, or a little HTML: p, br, strong, em, b, i, ul, ol, li and a link. The API removes everything else.',
        },
      ],
      save,
      story ? 'Save changes' : 'Create the story'
    ),
    el('h2', {}, 'Places and speakers'),
    places.node,
    speakers.node,
    where.node,
    by.node,
    story && mediaSection({ type: 'story', id: story.id }, 'story_media')
  );
}

// ---- files -----------------------------------------------------------------

const ROLES = {
  story_media: ['Pictures, audio and video', 'image/*,audio/*,video/*'],
  place_photo: ['Photos of the place', 'image/*'],
  place_name_audio: ['Spoken name of the place (audio)', 'audio/*'],
  speaker_photo: ['Photo of the speaker', 'image/*'],
};
const MAX_FILE = 90 * 1024 * 1024;

/** Saving draws the form again, and chosen files that were not sent would go. */
function nothingWaits() {
  for (const input of document.querySelectorAll('#view input[type=file]'))
    if (input.files.length)
      throw new Error('You chose files: press "Upload" first, then save.');
}

/**
 * The files of a story, a place or a speaker: upload (the bytes to
 * POST /v2/media, then POST /v2/attachments) and remove. A file over 90 MB
 * is not sent: this page does not send such files.
 */
export function mediaSection(owner, role) {
  const [title, accept] = ROLES[role];
  /** The attachments this page made: the API tells their id only once. */
  const made = new Map();
  const list = el('ul', { class: 'media-list' });
  const note = el('p', { class: 'status', role: 'status' });
  const input = el('input', {
    type: 'file',
    id: `upload-${role}`,
    accept,
    multiple: true,
  });
  const own = (file) => ({ attachment: made.get(file.fileId), ...file });

  async function refresh() {
    const { data } = await api(
      'GET',
      owner.type === 'story'
        ? `/v2/stories/${owner.id}`
        : `/v2/${owner.type}s/${owner.id}`
    );
    const photos = (data.photos ?? []).map((file) =>
      own({ ...file, as: file.renderable === false ? 'download' : 'picture' })
    );
    const files =
      owner.type === 'story'
        ? data.attachments
            .filter((file) => file.role === role)
            .map((file) => ({ ...file, attachment: file.id }))
        : role === 'place_photo'
          ? photos
          : role === 'place_name_audio'
            ? data.placenameAudio
              ? [
                  own({
                    ...data.placenameAudio,
                    as: 'audio',
                    originalName: 'Spoken name',
                  }),
                ]
              : []
            : data.photo
              ? [own({ ...data.photo, as: 'picture', originalName: 'Photo' })]
              : [];
    list.replaceChildren(
      ...files.map((file) =>
        el(
          'li',
          {},
          medium(file),
          file.attachment && button('Remove', () => detach(file), 'danger')
        )
      )
    );
  }

  async function detach(file) {
    if (!confirm(`Remove "${file.originalName}"?`)) return;
    await api('DELETE', `/v2/attachments/${file.attachment}`);
    made.delete(file.fileId);
    await refresh();
  }

  /** Each file by itself: one the API refuses does not stop the next. */
  async function attach() {
    note.textContent = '';
    const refused = [];
    for (const file of [...input.files]) {
      try {
        if (file.size > MAX_FILE) {
          note.textContent = `${file.name}: this page does not send files over 90 MB (${Math.round(file.size / 1024 / 1024)} MB).`;
          continue;
        }
        const { data } = await upload(file);
        made.set(
          data.id,
          (
            await api('POST', '/v2/attachments', {
              fileId: data.id,
              ownerType: owner.type,
              ownerId: owner.id,
              role,
            })
          ).data.id
        );
      } catch (error) {
        refused.push({
          status: error.status,
          message: `${file.name}: ${error.message}`,
        });
      }
    }
    input.value = '';
    await load(refresh);
    if (refused.length)
      throw Object.assign(
        new Error(refused.map(({ message }) => message).join(' | ')),
        { status: refused[0].status }
      );
  }

  load(refresh);
  return el(
    'section',
    { class: 'media' },
    el('h2', {}, title),
    list,
    el(
      'div',
      { class: 'field' },
      el('label', { htmlFor: input.id }, 'Choose files, up to 90 MB'),
      input,
      button('Upload', attach, 'primary')
    ),
    note
  );
}

// ---- places ----------------------------------------------------------------

function placeCard(place) {
  return el(
    'article',
    { class: 'card', 'data-place-id': place.id },
    el('h2', {}, link(place.name, `/places/${place.id}`)),
    el(
      'p',
      { class: 'badges' },
      place.region && badge(place.region),
      place.typeOfPlace && badge(place.typeOfPlace),
      place.latitude === null && badge('No coordinates: in the list only')
    )
  );
}

export function placesView() {
  const search = searchBox(
    'place-search',
    'A name, a region or a type of place',
    () => list.reset()
  );
  const list = paged(
    (offset) => page('places', { offset, search: search.value.trim() }),
    placeCard,
    'No place matches.'
  );
  return el(
    'section',
    {},
    heading(
      'Places',
      isEditor() && button('New place', () => go('/places/new'))
    ),
    el('div', { class: 'toolbar' }, labelled(search, 'Search')),
    list.node
  );
}

export async function placeView(id) {
  const { data: place } = await api('GET', `/v2/places/${id}`);
  const stories = paged(
    (offset) => storyPage({ offset, place: place.id }),
    storyCard,
    'No story at this place yet.'
  );
  return el(
    'article',
    {},
    back('places'),
    el('h1', {}, place.name),
    editButtons('places', place),
    el(
      'div',
      { class: 'media' },
      (place.photos ?? []).map((photo) =>
        medium({
          ...photo,
          as: photo.renderable === false ? 'download' : 'picture',
        })
      ),
      place.placenameAudio &&
        medium({
          ...place.placenameAudio,
          as: 'audio',
          originalName: 'Spoken name',
        })
    ),
    el('div', { class: 'text' }, rich(place.description ?? 'No text.')),
    facts([
      ['Region', place.region],
      ['Type of place', place.typeOfPlace],
      ['Latitude', place.latitude],
      ['Longitude', place.longitude],
    ]),
    place.latitude === null &&
      el(
        'p',
        { class: 'muted' },
        'No coordinates: this place is in the list only, not on the map.'
      ),
    el('h2', {}, 'Stories at this place'),
    stories.node
  );
}

/** Both coordinates, or neither; one alone goes to the API, which refuses it. */
const coordinates = ({ latitude, longitude }) =>
  latitude === '' && longitude === ''
    ? { latitude: null, longitude: null }
    : {
        latitude: latitude === '' ? null : Number(latitude),
        longitude: longitude === '' ? null : Number(longitude),
      };

export async function placeForm(id) {
  const place = id ? (await api('GET', `/v2/places/${id}`)).data : null;
  const save = async (v) => {
    nothingWaits();
    const fields = {
      name: v.name,
      description: v.description || null,
      typeOfPlace: v.typeOfPlace || null,
      region: v.region || null,
      ...coordinates(v),
    };
    if (!place)
      return go(
        `/places/${(await api('POST', '/v2/places', fields)).data.id}/edit`
      );
    await api('PATCH', `/v2/places/${place.id}`, fields);
    notice('Saved.');
    return go();
  };
  return el(
    'section',
    {},
    back('places'),
    el('h1', {}, place ? `Edit: ${place.name}` : 'New place'),
    form(
      [
        {
          name: 'name',
          label: 'Name',
          value: place?.name ?? '',
          required: true,
        },
        { name: 'region', label: 'Region', value: place?.region ?? '' },
        {
          name: 'typeOfPlace',
          label: 'Type of place',
          value: place?.typeOfPlace ?? '',
        },
        {
          name: 'latitude',
          label: 'Latitude',
          type: 'number',
          step: 'any',
          value: place?.latitude ?? '',
          hint: 'Give both latitude and longitude, or neither: a place without coordinates is in the list only.',
        },
        {
          name: 'longitude',
          label: 'Longitude',
          type: 'number',
          step: 'any',
          value: place?.longitude ?? '',
        },
        {
          name: 'description',
          label: 'Text',
          type: 'textarea',
          rows: 6,
          value: place?.description ?? '',
        },
      ],
      save,
      place ? 'Save changes' : 'Create the place'
    ),
    place && mediaSection({ type: 'place', id: place.id }, 'place_photo'),
    place && mediaSection({ type: 'place', id: place.id }, 'place_name_audio')
  );
}

// ---- speakers --------------------------------------------------------------

function speakerCard(speaker) {
  return el(
    'article',
    { class: 'card', 'data-speaker-id': speaker.id },
    speaker.photo && picture(speaker.photo.url),
    el('h2', {}, link(speaker.name, `/speakers/${speaker.id}`)),
    el(
      'p',
      { class: 'badges' },
      speaker.affiliation && badge(speaker.affiliation),
      speaker.status === 'inactive' && badge('Withdrawn')
    )
  );
}

export function speakersView() {
  const search = searchBox(
    'speaker-search',
    'A name or a speaker community',
    () => list.reset()
  );
  const list = paged(
    (offset) => page('speakers', { offset, search: search.value.trim() }),
    speakerCard,
    'No speaker matches.'
  );
  return el(
    'section',
    {},
    heading(
      'Speakers',
      isEditor() && button('New speaker', () => go('/speakers/new'))
    ),
    el('div', { class: 'toolbar' }, labelled(search, 'Search')),
    list.node
  );
}

export async function speakerView(id) {
  const { data: speaker } = await api('GET', `/v2/speakers/${id}`);
  const stories = paged(
    (offset) => storyPage({ offset, speaker: id }),
    storyCard,
    'No story of this speaker yet.'
  );
  return el(
    'article',
    {},
    back('speakers'),
    el('h1', {}, speaker.name),
    editButtons('speakers', speaker),
    speaker.photo && picture(speaker.photo.url, speaker.name),
    facts([
      ['Speaker community', speaker.affiliation],
      ['Born on', speaker.birthDate],
      [
        'Birthplace',
        (speaker.birthplace &&
          link(speaker.birthplace.name, `/places/${speaker.birthplace.id}`)) ||
          '—',
      ],
    ]),
    el('h2', {}, 'Stories of this speaker'),
    stories.node
  );
}

export async function speakerForm(id) {
  const speaker = id ? (await api('GET', `/v2/speakers/${id}`)).data : null;
  const birthplace = picker({
    kind: 'place',
    label: 'Birthplace (optional)',
  });
  if (speaker?.birthplace)
    birthplace.set(speaker.birthplace.id, speaker.birthplace.name);
  const save = async (v) => {
    nothingWaits();
    const fields = {
      name: v.name,
      affiliation: v.affiliation || null,
      birthDate: v.birthDate || null,
      birthplaceId: birthplace.value(),
    };
    if (!speaker)
      return go(
        `/speakers/${(await api('POST', '/v2/speakers', fields)).data.id}/edit`
      );
    await api('PATCH', `/v2/speakers/${speaker.id}`, fields);
    notice('Saved.');
    return go();
  };
  return el(
    'section',
    {},
    back('speakers'),
    el('h1', {}, speaker ? `Edit: ${speaker.name}` : 'New speaker'),
    form(
      [
        {
          name: 'name',
          label: 'Name',
          value: speaker?.name ?? '',
          required: true,
        },
        {
          name: 'affiliation',
          label: 'Speaker community',
          value: speaker?.affiliation ?? '',
        },
        {
          name: 'birthDate',
          label: 'Born on',
          type: 'date',
          value: speaker?.birthDate ?? '',
        },
      ],
      save,
      speaker ? 'Save changes' : 'Create the speaker'
    ),
    birthplace.node,
    speaker &&
      mediaSection({ type: 'speaker', id: speaker.id }, 'speaker_photo')
  );
}

// ---- the map ---------------------------------------------------------------

const STYLE = 'https://tiles.openfreemap.org/styles/liberty';
let map;

export async function mapView() {
  await refreshCommunity();
  const box = el('div', { class: 'map', id: 'map', tabindex: '0' });
  const status = el('p', { class: 'status', role: 'status' });
  const search = searchBox(
    'place-search',
    'A name, a region or a type of place',
    () => list.reset()
  );
  const list = paged(
    (offset) => page('places', { offset, search: search.value.trim() }),
    placeCard,
    'No place matches.'
  );
  draw(box, status);
  return el(
    'section',
    {},
    heading('Map'),
    status,
    box,
    el('h2', {}, 'All places'),
    el('div', { class: 'toolbar' }, labelled(search, 'Search')),
    list.node
  );
}

/**
 * The points of GET /v2/community on MapLibre, with the style of the map
 * settings or else OpenFreeMap. A click on a place opens it. Without the map
 * or its tiles the list below still has every place.
 */
async function draw(box, status) {
  const { points = [], mapConfig } = session.community ?? {};
  try {
    const maplibre = await import('../vendor/maplibre-gl/maplibre-gl.mjs');
    if (!box.isConnected) return;
    const css = new URL(
      '../vendor/maplibre-gl/maplibre-gl.css',
      import.meta.url
    ).href;
    if (!document.head.querySelector(`link[href="${css}"]`))
      document.head.append(el('link', { rel: 'stylesheet', href: css }));
    map?.remove();
    map = new maplibre.Map({
      container: box,
      style: mapConfig?.styleUrl || STYLE,
      center: [mapConfig?.centerLongitude ?? 0, mapConfig?.centerLatitude ?? 0],
      zoom: mapConfig?.zoom ?? 1,
    });
    box.maplibre = map; // for a test that asks where a place is on the screen
    map.on('error', () => {
      status.textContent =
        'The map or its tiles did not load. The places are in the list below.';
    });
    map.on('load', () => {
      map.addSource('places', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: points },
      });
      map.addLayer({
        id: 'places',
        type: 'circle',
        source: 'places',
        paint: {
          'circle-radius': 9,
          'circle-color': '#0b57d0',
          'circle-stroke-width': 2,
          'circle-stroke-color': '#ffffff',
        },
      });
      map.on('click', 'places', ({ features }) =>
        go(`/places/${features[0].id}`)
      );
      map.on('mouseenter', 'places', () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', 'places', () => {
        map.getCanvas().style.cursor = '';
      });
      if (points.length)
        map.fitBounds(
          points.reduce(
            (bounds, point) => bounds.extend(point.geometry.coordinates),
            new maplibre.LngLatBounds()
          ),
          { padding: 40, maxZoom: 12 }
        );
    });
  } catch {
    status.textContent =
      'The map did not load. The places are in the list below.';
  }
}
