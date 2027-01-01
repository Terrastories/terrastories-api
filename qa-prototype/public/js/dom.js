/**
 * Small helpers the views are built from. A text of the API only ever comes
 * into the page as text (`el` makes a text node of a string), never as markup.
 */
import { api, mediaUrl } from './api.js';
import { session } from './session.js';

/** One element: properties, then children (a string becomes a text node). */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'class') node.className = value;
    else if (name.startsWith('on'))
      node.addEventListener(name.slice(2).toLowerCase(), value);
    else if (name in node) node[name] = value;
    else node.setAttribute(name, value === true ? '' : String(value));
  }
  node.append(
    ...children
      .flat(Infinity)
      .filter(
        (child) => child !== null && child !== undefined && child !== false
      )
      .map((child) =>
        child instanceof Node ? child : document.createTextNode(String(child))
      )
  );
  return node;
}

const view = document.querySelector.bind(document);

export const link = (label, path) => el('a', { href: `#${path}` }, label);
export const badge = (text) => el('span', { class: 'badge' }, text);
/** The title of a view with the buttons that act on the whole list. */
export const heading = (title, ...actions) =>
  el(
    'div',
    { class: 'heading' },
    el('h1', {}, title),
    el('p', { class: 'actions' }, ...actions)
  );
/** Name and value pairs. */
export const facts = (pairs) =>
  el(
    'dl',
    { class: 'facts' },
    pairs.flatMap(([term, value]) => [
      el('dt', {}, term),
      el('dd', {}, value ?? '—'),
    ])
  );
/** A date of the API (ISO 8601) as year-month-day. */
export const day = (iso) => (iso ? iso.slice(0, 10) : '—');
/** Nodes joined by a comma. */
export const joined = (nodes) =>
  nodes.flatMap((node, at) => (at ? [', ', node] : [node]));

/** Opens a view (`'/stories/5'`), or draws the current one again. */
export function go(path = location.hash.slice(1) || '/stories') {
  const target = `#${path}`;
  if (location.hash === target) dispatchEvent(new Event('hashchange'));
  else location.hash = target;
}

// ---- errors and button actions --------------------------------------------

export function clearError() {
  const box = view('#error');
  view('#notice').before(box); // home, when it was in a dialog
  box.hidden = true;
  box.replaceChildren();
  view('#notice').textContent = '';
}

/** A line that says that an action worked; the next action makes it go. */
export function notice(text) {
  view('#notice').textContent = text;
}

/** An error of the API as its status and its text; it stays until dismissed or until the next action. */
export function showError(error) {
  const box = view('#error');
  box.replaceChildren(
    el('span', {}, [error.status, error.message].filter(Boolean).join(' — ')),
    el(
      'button',
      {
        type: 'button',
        class: 'close',
        'aria-label': 'Close',
        onclick: clearError,
      },
      '×'
    )
  );
  // The open dialog covers the header: the error goes into the dialog.
  const open = view('#dialog[open]');
  if (open) open.prepend(box);
  else view('#notice').before(box);
  box.hidden = false;
}

/** Shows an error. After a 401 it asks whether the session ended: a wrong current password is a 401 too. */
async function failed(error) {
  if (error.status === 401 && session.user)
    try {
      await api('GET', '/v2/auth/me', undefined, [401]);
    } catch (answer) {
      if (answer.status === 401) {
        view('#dialog').close();
        // A form with a text stays, so that nobody loses what they typed.
        if (view('#view textarea'))
          error = new Error(
            'You are signed out. Copy your text, then load the page again and sign in.'
          );
        else dispatchEvent(new Event('signed-out'));
      }
    }
  showError(error);
}

/** What the page does by itself (a list that loads): what the last action said stays. */
export async function load(work) {
  try {
    await work();
  } catch (error) {
    await failed(error);
  }
}

/** What a button does: the old error goes, a new one shows and stays. */
export async function run(work) {
  clearError();
  await load(work);
}

export const button = (label, onClick, className) =>
  el(
    'button',
    { type: 'button', class: className, onclick: () => run(onClick) },
    label
  );

/** Asks before something cannot be undone. */
export const confirmDelete = (what) =>
  confirm(`Delete the ${what}? This cannot be undone.`);

// ---- rich text -------------------------------------------------------------

const TAGS = ['P', 'BR', 'STRONG', 'EM', 'B', 'I', 'UL', 'OL', 'LI'];

/**
 * A description of the API: only the tags the API allows, made again one by
 * one, and a link only to http, https or mail. The parsed document is never
 * shown and runs nothing.
 */
export function rich(html) {
  const copy = (from) =>
    [...from.childNodes].flatMap((node) => {
      if (node.nodeType === Node.TEXT_NODE) return [node.data];
      if (node.nodeType !== Node.ELEMENT_NODE) return [];
      if (/^(SCRIPT|STYLE|TEMPLATE)$/.test(node.tagName)) return [];
      if (TAGS.includes(node.tagName))
        return [el(node.tagName, {}, copy(node))];
      const href = node.tagName === 'A' && node.getAttribute('href');
      return href && /^(https?:\/\/|mailto:)/i.test(href)
        ? [
            el(
              'a',
              { href, target: '_blank', rel: 'noopener noreferrer nofollow' },
              copy(node)
            ),
          ]
        : copy(node);
    });
  return copy(new DOMParser().parseFromString(html, 'text/html').body);
}

// ---- forms -----------------------------------------------------------------

let ids = 0;

/** The three audiences the API knows, each in a few words. */
export const AUDIENCE = [
  { value: 'public', label: 'Public — everyone, also without signing in' },
  {
    value: 'community',
    label: 'Members — signed-in members, editors and admins',
  },
  { value: 'editors', label: 'Editors — editors and admins only' },
];
export const audienceLabel = (value) =>
  AUDIENCE.find((audience) => audience.value === value)?.label.split(
    ' — '
  )[0] ?? value;

/** A labelled field: `type` text, password, search, date, number, file, textarea or select (with `options`). */
export function field({
  name,
  label,
  type = 'text',
  value = '',
  options,
  hint,
  ...attrs
}) {
  const id = `field-${++ids}`;
  const control = options
    ? el(
        'select',
        { id, name, ...attrs },
        el('option', { value: '' }, 'Choose…'),
        options.map((option) =>
          el(
            'option',
            {
              value: option.value,
              selected: String(option.value) === String(value),
            },
            option.label
          )
        )
      )
    : el(
        type === 'textarea' ? 'textarea' : 'input',
        // A textarea has no type to set (and loses its value when one is).
        type === 'textarea'
          ? { id, name, value, ...attrs }
          : { id, name, type, value, ...attrs }
      );
  return el(
    'div',
    { class: 'field' },
    el('label', { htmlFor: id }, label),
    control,
    hint && el('p', { class: 'hint' }, hint)
  );
}

/** A form of fields; `submit` gets the value of each field by its name, and the form (to reset it). */
export function form(specs, submit, label = 'Save') {
  const node = el(
    'form',
    {},
    specs.map(field),
    el('button', { type: 'submit', class: 'primary' }, label)
  );
  node.addEventListener('submit', (event) => {
    event.preventDefault();
    const values = Object.fromEntries(
      specs.map(({ name }) => [name, node.elements.namedItem(name).value])
    );
    return run(() => submit(values, node));
  });
  return node;
}

// ---- lists and files -------------------------------------------------------

export const LIMIT = 20;

/**
 * A list that follows the pages of the API: `next(offset)` gives a page (items
 * and whether another follows) and a "More" button asks for it. `reset()`
 * starts again from the first page.
 */
export function paged(next, row, empty = 'Nothing here yet.') {
  const list = el('ul', { class: 'cards' });
  const status = el('p', { class: 'status', role: 'status' });
  const more = button('More', fill, 'more');
  more.hidden = true;
  let offset = 0;
  let generation = 0;
  async function fill() {
    const mine = ++generation;
    const { items, hasNextPage } = await next(offset);
    if (mine !== generation) return;
    if (offset === 0) list.replaceChildren();
    list.append(...items.map((item) => el('li', {}, row(item))));
    offset += items.length;
    status.textContent = list.children.length ? '' : empty;
    more.hidden = !hasNextPage;
  }
  load(fill);
  return {
    node: el('section', {}, list, status, more),
    reset: () => {
      offset = 0;
      return run(fill);
    },
  };
}

const IMAGE = /^image\/(png|jpeg|webp|gif)$/;

/** One page of a list of the API (`places`, `speakers`, `users`): its `data` and `meta`. */
export async function page(kind, { offset, search = '' }) {
  const query = new URLSearchParams({ limit: LIMIT, offset });
  if (search) query.set('search', search);
  const { data, meta } = await api('GET', `/v2/${kind}?${query}`);
  return { items: data, hasNextPage: meta.hasNextPage };
}

/** A search box that starts the list again after a pause in typing, or at once on Enter. */
export function searchBox(id, placeholder, search) {
  let timer;
  return el('input', {
    type: 'search',
    id,
    placeholder,
    oninput: () => {
      clearTimeout(timer);
      timer = setTimeout(search, 400);
    },
    onkeydown: (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        search();
      }
    },
  });
}

/**
 * A picture of the API; the browser loads it only when it is seen. A picture
 * that does not arrive goes (its name stays, when it has one).
 */
export function picture(url, alt = '') {
  const img = el('img', {
    src: mediaUrl(url),
    alt,
    loading: 'lazy',
    decoding: 'async',
    crossOrigin: 'use-credentials',
    onerror: () =>
      img.replaceWith(
        ...(alt
          ? [
              el(
                'span',
                { class: 'muted' },
                `The picture did not load (${alt}).`
              ),
            ]
          : [])
      ),
  });
  return img;
}

/**
 * A file of the API as its type asks for: a picture, a player with controls,
 * or a download (the API serves PDF, DOCX, TIFF and HEIC as attachments that
 * a browser cannot draw). `as` says the kind when the API gives no MIME type.
 */
export function medium({
  url,
  mimeType = '',
  as,
  originalName = '',
  byteSize = 0,
}) {
  const target = mediaUrl(url);
  const kind =
    as ??
    (IMAGE.test(mimeType)
      ? 'picture'
      : mimeType.startsWith('audio/')
        ? 'audio'
        : mimeType.startsWith('video/')
          ? 'video'
          : 'download');
  if (kind === 'picture') return picture(url, originalName);
  if (kind === 'audio' || kind === 'video')
    return el(
      kind,
      {
        src: target,
        controls: true,
        preload: 'none',
        crossOrigin: 'use-credentials',
      },
      el('a', { href: target }, 'Download')
    );
  return el(
    'a',
    { href: target, class: 'download' },
    `Download ${originalName} (${mimeType || 'file'}, ${Math.ceil(byteSize / 1024)} kB)`
  );
}

/**
 * Choose places or speakers with a search, never from a whole list: type a
 * name, press Enter, press Add. `value()` gives the chosen id, or the ids.
 */
export function picker({ kind, label, multiple = false }) {
  const chosen = new Map();
  const chips = el('ul', { class: 'chips' });
  const results = el('ul', { class: 'results' });
  const paint = () =>
    chips.replaceChildren(
      ...[...chosen].map(([id, name]) =>
        el(
          'li',
          {},
          name,
          el(
            'button',
            {
              type: 'button',
              'aria-label': `Remove ${name}`,
              onclick: () => {
                chosen.delete(id);
                paint();
              },
            },
            '×'
          )
        )
      )
    );
  const search = field({
    name: 'search',
    label,
    type: 'search',
    placeholder: 'Type a name and press Enter',
  });
  const find = (event) => {
    event.preventDefault();
    return run(async () => {
      const word = search.querySelector('input').value.trim();
      const { data } = await api(
        'GET',
        `/v2/${kind}s?limit=10&search=${encodeURIComponent(word)}`
      );
      results.replaceChildren(
        el(
          'li',
          { class: 'muted' },
          data.length ? `Found ${data.length}. Add one:` : 'Nothing found.'
        ),
        ...data.map((item) =>
          el(
            'li',
            {},
            item.name,
            ' ',
            el(
              'button',
              {
                type: 'button',
                onclick: () => {
                  if (!multiple) chosen.clear();
                  chosen.set(item.id, item.name);
                  paint();
                },
              },
              'Add'
            )
          )
        )
      );
    });
  };
  return {
    node: el(
      'fieldset',
      { class: 'picker' },
      el('legend', {}, label),
      el('form', { onsubmit: find }, search),
      results,
      chips
    ),
    set: (id, name) => chosen.set(id, name) && paint(),
    value: () =>
      multiple ? [...chosen.keys()] : ([...chosen.keys()][0] ?? null),
  };
}

// ---- dialogs and the clipboard ---------------------------------------------

/** The one error line goes home before a dialog gets new content. */
const clearErrorIn = (box) => box.contains(view('#error')) && clearError();

/** Shows content in the dialog of the page. */
export function dialog(title, ...content) {
  const box = view('#dialog');
  if (box.open) box.close();
  clearErrorIn(box);
  box.replaceChildren(
    el(
      'button',
      {
        type: 'button',
        class: 'close',
        'aria-label': 'Close',
        onclick: () => box.close(),
      },
      '×'
    ),
    el('h2', {}, title),
    ...content
  );
  box.showModal();
}

/** A button that copies `text()`; it says so, or how to copy by hand. */
export function copyButton(text, label = 'Copy') {
  const status = el('span', { role: 'status' });
  return el(
    'span',
    { class: 'copy' },
    el(
      'button',
      {
        type: 'button',
        onclick: () =>
          run(async () => {
            try {
              await navigator.clipboard.writeText(text());
              status.textContent = 'Copied.';
            } catch {
              status.textContent =
                'Could not copy: select the text and copy it.';
            }
          }),
      },
      label
    ),
    status
  );
}
