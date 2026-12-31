/**
 * Small copies of V1's signed-in pages, after the templates of the commit
 * pinned in scripts/shadow/sandbox/compose.yml (rails/app/views). Synthetic.
 */
export const escape = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export interface Person {
  id: number;
  name: string;
  photo?: string;
}

/** An original file's address; "id" stands for the blob's signed id. */
export const blobUrl = (id: string, name = 'file.png') =>
  `/rails/active_storage/blobs/redirect/${id}/${name}?locale=en`;
/** A resized picture's address. */
export const variantUrl = (id: string, name = 'file.png') =>
  `http://v1.test/rails/active_storage/representations/redirect/${id}/variation/${name}`;

const image = (src: string, name: string, className: string) =>
  `<img alt="${escape(name)}" title="${escape(name)}" class="${className}" src="${src}" />`;

/** layouts/dashboard.html.erb */
export const dashboard = (path: string, main: string) => `<!DOCTYPE html>
<html lang="en">
  <head>
    <title>Stories - Terrastories</title>
    <meta name="csrf-token" content="t" />
    <script src="/assets/dashboard.js"></script>
  </head>
  <body class="content-wrapper">
    <svg><symbol id="icon-location-pin"><path d="M0 0"></symbol></svg>
    <div class="content-sidebar">
      <nav>
        <img alt="Terrastories" class="header--logo" src="/assets/logocombo.svg" />
        <h1>ZZSECRET &amp; community</h1>
        <a href="/en/member/stories">Stories</a>
        <a href="/en/member/speakers">Speakers</a>
        <a href="/en/member/places">Places</a>
      </nav>
      <div class="language-picker">
        <span class="tooltip"><a class="badge selected" alt="en" href="/en${path}">en</a></span>
        <span class="tooltip"><a class="badge" alt="pt" href="/pt${path}">pt</a></span>
      </div>
    </div>
    <div class="content-main">
      <form class="search" role="search" method="get" action=/en/member/search>
        <input placeholder=Search class="search__input" type="search" name="search" value="" />
      </form>
      <div class="user-nav">
        <img class="img img--rounded img--mini" src="${variantUrl('own-photo')}" />
        <a href="/en/profile">Profile</a>
      </div>
      <main>
        ${main}
      </div>
    </div>
  </body>
  <script type="text/javascript">
    let next_page = entries[0].target.querySelector("a[rel=next]")
  </script>
</html>
`;

/** dashboard/{stories,places,speakers,search}/index.html.erb */
export const list = (
  page: 'stories' | 'places' | 'speakers' | 'search',
  ids: string[],
  options: {
    next?: number;
    limit?: number;
    places?: number[];
    speakers?: number[];
  } = {}
) => {
  const select = (name: string, values: number[] = []) =>
    `<select name="${name}" id="${name}"><option value="">All</option>${values
      .map((id) => `<option value="${id}">ZZSECRET</option>`)
      .join('\n')}</select>`;
  const heading =
    page === 'stories'
      ? `<a class="btn" href="/en/member/stories/new">New</a><form class="filters" action="/en/member/stories" method="get">${select('place', options.places)}${select('speaker', options.speakers)}</form>`
      : '<h2>ZZSECRET</h2>';
  const entries = ids.map((path) =>
    page === 'search'
      ? `<div class="row"><div class="cell"><mark>ZZSECRET</mark></div><div class="cell cell--15 cell--right"><a href="/en/member/${path}">Show</a></div></div>`
      : `<a class="card" href="/en/member/${path}"><div><h3>ZZSECRET &lt;a href=&quot;/en/member/${page}/999&quot;&gt;</h3><svg class="icon"><use href="#icon-location-pin"></svg></div></a>`
  );
  const next =
    options.next === undefined
      ? ''
      : `<a rel="next" href="http://v1.test/en/member/${page}?limit=${options.limit}&amp;offset=${options.next}">Next</a>`;
  return dashboard(
    '/member/' + page,
    `<div class="page-heading">${heading}</div><div class="page-content"><div class="infinite-scroll">${
      entries.length === 0
        ? '<p>No results</p>'
        : `<div data-infinite-scroll="entries" class="collection">${entries.join('\n')}</div><div data-infinite-scroll="pagination">${next}</div>`
    }</div></div>`
  );
};

const nested = (stories: number[]) =>
  `<div class="collection">${
    stories.length === 0
      ? '<p>No stories</p>'
      : stories
          .map(
            (id) =>
              `<a class="card" href="/en/member/stories/${id}"><div><h3>ZZSECRET</h3></div></a>`
          )
          .join('\n')
  }</div>`;

const map = (markers: unknown) => `<script>
Terrastories.map_utils.staticMap(
  true,
  {
    accessToken: "ZZSECRET",
    container: "static-map", // container ID
    zoom: 2.0,
  },
  ${JSON.stringify(markers).replace(/</g, '\\u003c')}
)
</script>`;
const feature = (id: number) => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [1, 2] },
  properties: { 'marker-symbol': '<' },
  id,
});

/** dashboard/stories/show.html.erb and _media.html.erb */
export const story = (
  id: number,
  options: {
    places?: number[];
    interviewer?: Person;
    people?: Person[];
    media?: string[];
  }
) =>
  dashboard(
    '/member/stories/' + id,
    `<div class="page-heading"><h2>ZZSECRET</h2><a class="btn" href="/en/member/stories/${id}/edit">Edit</a></div>
<div class="two-columns">
  <div class="two-columns-right column-fixed-350">
    <section><div id="static-map"></div></section>
    <section class="collection">${[
      ...(options.interviewer
        ? [{ ...options.interviewer, label: 'Interviewer' }]
        : []),
      ...(options.people ?? []).map((one) => ({ ...one, label: 'Speaker' })),
    ]
      .map(
        ({ name, photo, label }) =>
          `<span class="card card--mini card--center">${image(
            photo ? variantUrl(photo) : '/assets/speaker-ab12.png',
            name,
            'img--rounded'
          )}<div>${escape(name)}</div><div class="small">${label}</div></span>`
      )
      .join('\n')}</section>
  </div>
  <div class="two-columns-left">
    <p class="render-lines">ZZSECRET <strong class="media">bold</strong></p>
    ${(options.media ?? [])
      .map((html) => `<p class="media">${html}</p>`)
      .join('\n')}
  </div>
</div>
${map({ type: 'FeatureCollection', features: (options.places ?? []).map(feature) })}`
  );

export const picture = (blob: string, name?: string) =>
  `<img src="${variantUrl(blob, name)}" />`;
export const video = (blob: string) =>
  `<video controls id="video-player-1" poster="${variantUrl('poster')}"><source src="${blobUrl(blob, 'v.mp4')}"/>No video</video>`;

const avatar = (name: string, photo: string | undefined, rest: string) =>
  `<div class="columns"><div class="avatar-card">${image(
    photo ? variantUrl(photo) : '/assets/home-icon-ab12.svg',
    name,
    'img--rounded img--mega'
  )}<h2>${escape(name)}${rest}</h2></div></div>`;

/** dashboard/places/show.html.erb */
export const place = (
  { id, name, photo }: Person,
  stories: number[],
  audio?: string
) =>
  dashboard(
    '/member/places/' + id,
    avatar(
      name,
      photo,
      audio
        ? `<audio class="audio-player" src="${blobUrl(audio, 'n.mp3')}"></audio><svg class="icon audio"></svg>`
        : ''
    ) +
      nested(stories) +
      map(feature(id))
  );

/** dashboard/speakers/show.html.erb */
export const speaker = (
  { id, name, photo }: Person,
  stories: number[],
  details: string[] = []
) =>
  dashboard(
    '/member/speakers/' + id,
    avatar(
      name,
      photo,
      `<div class="small separated">${details.map((d) => `<span>${d}</span>`).join('')}</div>`
    ) + nested(stories)
  );

/** home/index.html.erb with home/_home.json.jbuilder */
export const home = (
  role: string,
  stories: Array<{
    id: number;
    places: number[];
    speakers: number[];
    links?: number[];
  }>
) => {
  const props = {
    stories: stories.map(({ id, places, speakers, links = [] }) => ({
      id,
      title: 'ZZSECRET "quoted" <b>',
      places: places.map((place) => ({ id: place, name: 'ZZSECRET' })),
      speakers: speakers.map((person) => ({ id: person, name: 'ZZSECRET' })),
      media_links: links.map((link) => ({ id: link })),
    })),
    user: { role, display_name: 'ZZSECRET' },
  };
  return `<!DOCTYPE html><html><head><title>ZZSECRET</title></head><body><div data-react-class="App" data-react-props="${escape(JSON.stringify(props))}" data-react-cache-id="App-0"></div></body></html>`;
};

/** sessions/new.html.erb */
export const login = (token = 'form-token') =>
  `<!DOCTYPE html><html><body><div class="login"><form class="new_user" action="/en/login" accept-charset="UTF-8" method="post"><input type="hidden" name="authenticity_token" value="${token}" autocomplete="off" /><input type="text" name="user[login]" /><input type="password" name="user[password]" /></form></div></body></html>`;
