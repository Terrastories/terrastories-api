/**
 * The shell of the page: the header (the community, the navigation, who is
 * signed in), the error that stays, and the view the address after `#` names.
 * A view a role may not have is not drawn and makes no request.
 */
import { api } from './api.js';
import {
  button,
  clearError,
  copyButton,
  dialog,
  el,
  form,
  go,
  link,
  notice,
  showError,
} from './dom.js';
import * as content from './content.js';
import * as admin from './admin.js';
import * as checklist from './checklist.js';
import {
  changePassword,
  enter,
  isAdmin,
  isEditor,
  recoveryCodes,
  session,
  signIn,
  signInWithCode,
  signOut,
} from './session.js';

const view = document.querySelector.bind(document);
/** [the address after the #, the role it needs (else every role), the view]. */
const ROUTES = [
  ['stories', content.storiesView],
  ['stories/new', 'editor', content.storyForm],
  ['stories/(\\d+)/edit', 'editor', content.storyForm],
  ['stories/(\\d+)', content.storyView],
  ['places', content.placesView],
  ['places/new', 'editor', content.placeForm],
  ['places/(\\d+)/edit', 'editor', content.placeForm],
  ['places/(\\d+)', content.placeView],
  ['speakers', content.speakersView],
  ['speakers/new', 'editor', content.speakerForm],
  ['speakers/(\\d+)/edit', 'editor', content.speakerForm],
  ['speakers/(\\d+)', content.speakerView],
  ['map', content.mapView],
  ['users', 'admin', admin.usersView],
  ['settings', 'admin', admin.settingsView],
  ['recovery', 'admin', recoveryView],
].map(([rule, ...rest]) => [new RegExp(`^/${rule}$`), ...rest]);
const NAV = [
  ['Stories', '/stories'],
  ['Places', '/places'],
  ['Speakers', '/speakers'],
  ['Map', '/map'],
  ['Users', '/users', isAdmin],
  ['Settings', '/settings', isAdmin],
];

const show = (node) => {
  const main = view('#view');
  main.replaceChildren(node);
  main.focus();
};

// ---- the views of the shell ------------------------------------------------

function signInView() {
  const community = {
    name: 'community',
    label: 'Community',
    hint: 'Only when the sign-in name is an email that exists in more than one community: the short name of the community.',
  };
  const same = (v) => {
    if (v.password !== v.again) throw new Error('The two passwords differ.');
  };
  return el(
    'section',
    { class: 'narrow' },
    el('h1', {}, 'Sign in'),
    el(
      'p',
      { class: 'muted' },
      'The password is stretched in this browser. The API gets a key, never the password.'
    ),
    form(
      [
        {
          name: 'identifier',
          label: 'Sign-in name (username or email)',
          required: true,
          autocomplete: 'username',
        },
        {
          name: 'password',
          label: 'Password',
          type: 'password',
          required: true,
          autocomplete: 'current-password',
        },
        community,
      ],
      async (v) => {
        await signIn(v);
        go('/stories');
      },
      'Sign in'
    ),
    el(
      'details',
      {},
      el('summary', {}, 'I have a one-time code instead'),
      el(
        'p',
        { class: 'muted' },
        'An admin made the code. With it you choose your own password.'
      ),
      form(
        [
          {
            name: 'identifier',
            label: 'Sign-in name',
            hint: 'Leave it empty when the code alone is enough.',
            autocomplete: 'username',
          },
          {
            name: 'code',
            label: 'One-time code',
            required: true,
            autocomplete: 'off',
          },
          {
            name: 'password',
            label: 'New password',
            type: 'password',
            required: true,
            autocomplete: 'new-password',
          },
          {
            name: 'again',
            label: 'New password, again',
            type: 'password',
            required: true,
            autocomplete: 'new-password',
          },
        ],
        async (v) => {
          same(v);
          await signInWithCode(v);
          go('/stories');
        },
        'Sign in with the code'
      )
    )
  );
}

function passwordDialog() {
  dialog(
    'Change your password',
    form(
      [
        {
          name: 'current',
          label: 'Current password',
          type: 'password',
          required: true,
          autocomplete: 'current-password',
        },
        {
          name: 'next',
          label: 'New password',
          type: 'password',
          required: true,
          autocomplete: 'new-password',
        },
        {
          name: 'again',
          label: 'New password, again',
          type: 'password',
          required: true,
        },
      ],
      async (v, node) => {
        if (v.next !== v.again)
          throw new Error('The two new passwords differ.');
        await changePassword(v.current, v.next);
        node.reset();
        view('#dialog').close();
        notice('Password changed.');
      }
    )
  );
}

/** The gate of an admin without recovery codes; the codes show once. */
function recoveryView() {
  return el(
    'section',
    { class: 'narrow' },
    el('h1', {}, 'Recovery codes'),
    el(
      'p',
      {},
      session.gated
        ? 'The API wants recovery codes before anything else opens. Ask for them with your password, then copy them: they show only this once.'
        : 'New codes make the old ones useless. They show only this once.'
    ),
    form(
      [
        {
          name: 'password',
          label: 'Your password',
          type: 'password',
          required: true,
          autocomplete: 'current-password',
        },
      ],
      async (v, node) => {
        const data = await recoveryCodes(v.password);
        node.reset();
        dialog(
          'Your recovery codes',
          el(
            'p',
            {},
            `${data.codes.length} codes. Each one signs you in once when you lose the password. The API will not show them again.`
          ),
          el(
            'ol',
            { class: 'codes' },
            data.codes.map((code) => el('li', {}, code))
          ),
          copyButton(() => data.codes.join('\n'), 'Copy all codes'),
          button(
            'I have copied them',
            () => {
              view('#dialog').close();
              go('/stories');
            },
            'primary'
          )
        );
        // The codes are on the screen, over the menu: now open the community.
        if (session.gated) await enter(session.user);
        dispatchEvent(new Event('session'));
      },
      'Show my codes'
    ),
    button(
      'Continue',
      async () => {
        if (session.gated) await enter(session.user);
        go('/stories');
      },
      'primary'
    )
  );
}

// ---- the header ------------------------------------------------------------

function paint(path) {
  const { community, user } = session;
  document.title = community ? `${community.name} — QA` : 'QA page';
  view('#community').textContent = community
    ? `${community.name} (${community.visibility})`
    : '';
  view('#nav').replaceChildren(
    ...NAV.filter(([, , only]) => !only || only()).map(([label, to]) => {
      const a = link(label, to);
      if (path === to || path.startsWith(`${to}/`))
        a.setAttribute('aria-current', 'page');
      return a;
    })
  );
  view('#me').replaceChildren(
    ...(user
      ? [
          el('span', {}, `${user.displayName ?? user.username} — ${user.role}`),
          button('Change password', passwordDialog),
          isAdmin() && button('Recovery codes', () => go('/recovery')),
          button('Sign out', async () => {
            await signOut();
            await draw();
          }),
        ].filter(Boolean)
      : [])
  );
}

// ---- the views by address --------------------------------------------------

let visit = 0;
let last;

/** Forgets the session without a request (the API already refused it). */
function forget() {
  for (const key of ['user', 'community', 'typed', 'typedCommunity'])
    session[key] = null;
  session.gated = false;
}

async function draw() {
  const mine = ++visit;
  const path = location.hash.slice(1) || '/stories';
  // The same view drawn again keeps what the last action said.
  if (last !== undefined && last !== path) clearError();
  last = path;
  show(el('p', { class: 'status' }, 'Loading…'));
  paint(path);
  if (!session.user) return show(signInView());
  if (session.gated && path !== '/recovery') return go('/recovery');
  // A gated admin has no community yet: the recovery view is the one to draw.
  if (!session.gated && !session.community)
    return show(
      session.user.communityId
        ? el(
            'section',
            {},
            el('h1', {}, 'The community did not load'),
            el('p', {}, 'The error of the API is above.'),
            button('Try again', () => enter(session.user).then(draw))
          )
        : el(
            'section',
            { class: 'narrow' },
            el('h1', {}, 'No community for this account'),
            el(
              'p',
              {},
              'The API gives this account no community to read here. Sign in with an account of a community.'
            )
          )
    );
  const route = ROUTES.find(([pattern]) => pattern.test(path));
  if (!route) return go('/stories');
  const role = typeof route[1] === 'string' ? route[1] : null;
  if (role && !(role === 'admin' ? isAdmin() : isEditor()))
    return show(
      el(
        'section',
        {},
        el('h1', {}, 'Not for this role'),
        el('p', {}, `A ${session.user.role} has no such page here.`),
        el('p', {}, link('Back to the stories', '/stories'))
      )
    );
  try {
    const match = route[0].exec(path);
    const node = await route.at(-1)(...match.slice(1));
    if (mine === visit) show(node);
  } catch (error) {
    if (error.status === 401) {
      // The session is gone: it ended, or the password or the role changed.
      forget();
      await draw();
      return showError(error);
    }
    if (
      error.status === 403 &&
      error.body?.code === 'recovery_codes_required'
    ) {
      session.gated = true;
      return draw();
    }
    if (mine === visit)
      show(el('p', {}, link('Back to the stories', '/stories')));
    showError(error);
  }
}

async function boot() {
  addEventListener('hashchange', draw);
  view('#skip').addEventListener('click', (event) => {
    event.preventDefault();
    view('#view').focus();
  });
  addEventListener('session', () =>
    paint(location.hash.slice(1) || '/stories')
  );
  addEventListener('signed-out', () => {
    forget();
    draw();
  });
  view('#checklist-open').addEventListener('click', checklist.open);
  let signedIn = null;
  try {
    // 401 is the answer when nobody is signed in: not an error to show.
    signedIn = (await api('GET', '/v2/auth/me', undefined, [401])).user;
    await enter(signedIn);
  } catch (error) {
    if (error.status !== 401) showError(error);
  }
  await draw();
}

boot();
