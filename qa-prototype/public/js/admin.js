/**
 * What only an admin sees: the users of the community (the router keeps the
 * other roles out, so no request is ever made for them) and its settings.
 */
import { api } from './api.js';
import {
  badge,
  button,
  copyButton,
  dialog,
  el,
  form,
  go,
  heading,
  notice,
  page,
  paged,
  run,
} from './dom.js';
import { session } from './session.js';

const ROLES = [
  ['viewer', 'Viewer'],
  ['member', 'Member'],
  ['editor', 'Editor'],
  ['admin', 'Admin'],
];

/** The one-time code of a user: the API shows it once. */
function codeDialog(user, { data }) {
  dialog(
    `One-time code for ${user.displayName ?? user.username}`,
    el(
      'p',
      {},
      'The API shows this code only once. With it, the user signs in and chooses a password (details "I have a one-time code" on the sign-in page).'
    ),
    el('p', { class: 'code' }, data.code),
    copyButton(() => data.code, 'Copy the code'),
    el(
      'p',
      { class: 'muted' },
      `Valid until ${new Date(data.expiresAt).toLocaleString('en-GB')}.`
    )
  );
}

function newUser() {
  const create = async (v) => {
    const { data: user } = await api('POST', '/v2/users', {
      username: v.username,
      email: v.email || null,
      displayName: v.displayName || null,
      role: v.role,
    });
    notice(`Made the user ${user.username}.`);
    go();
    try {
      codeDialog(user, await api('POST', `/v2/users/${user.id}/login-codes`));
    } catch (error) {
      document.querySelector('#dialog').close();
      error.message = `The user was made, but not the code (${error.message}). Press "New code" in the list.`;
      throw error;
    }
  };
  dialog(
    'New user',
    form(
      [
        {
          name: 'username',
          label: 'Username',
          required: true,
          hint: 'No spaces. It is unique.',
        },
        { name: 'email', label: 'Email (optional)', type: 'email' },
        { name: 'displayName', label: 'Display name (optional)' },
        {
          name: 'role',
          label: 'Role',
          type: 'select',
          value: 'viewer',
          options: ROLES.map(([value, label]) => ({ value, label })),
        },
      ],
      create,
      'Make the user and its one-time code'
    )
  );
}

async function setStatus(user, status) {
  const name = user.displayName ?? user.username;
  if (
    status === 'disabled' &&
    !confirm(`Disable ${name}? They cannot sign in until enabled again.`)
  )
    return;
  await api('PATCH', `/v2/users/${user.id}`, { status });
  notice(`${name} is ${status}.`);
  go();
}

function userRow(user) {
  const name = user.displayName ?? user.username ?? `User ${user.id}`;
  const role = el(
    'select',
    { 'aria-label': `Role of ${name}` },
    ROLES.map(([value, label]) =>
      el('option', { value, selected: value === user.role }, label)
    )
  );
  return el(
    'article',
    { class: 'card', 'data-user-id': user.id },
    el('h2', {}, name),
    el(
      'p',
      { class: 'muted' },
      [user.username, user.email].filter(Boolean).join(' · ')
    ),
    el(
      'p',
      { class: 'badges' },
      badge(ROLES.find(([value]) => value === user.role)?.[1] ?? user.role),
      user.status === 'disabled' && badge('Disabled')
    ),
    user.id === session.user.id
      ? el('p', { class: 'muted' }, 'Your own account.')
      : el(
          'p',
          { class: 'actions' },
          role,
          button('Save role', () =>
            api('PATCH', `/v2/users/${user.id}`, { role: role.value }).then(
              () => {
                notice(`Role saved: ${role.value}.`);
                return go();
              }
            )
          ),
          user.status === 'disabled'
            ? button('Enable', () => setStatus(user, 'active'))
            : button('Disable', () => setStatus(user, 'disabled'), 'danger'),
          button('New code', () =>
            run(async () =>
              codeDialog(
                user,
                await api('POST', `/v2/users/${user.id}/login-codes`)
              )
            )
          )
        )
  );
}

export function usersView() {
  const list = paged(
    (offset) => page('users', { offset }),
    userRow,
    'No user.'
  );
  return el(
    'section',
    {},
    heading('Users', button('New user', newUser, 'primary')),
    list.node
  );
}

export function settingsView() {
  const community = session.community;
  const save = async (v) => {
    session.community = (
      await api('PATCH', '/v2/community', {
        name: v.name,
        description: v.description || null,
        locale: v.locale,
        country: v.country || null,
      })
    ).data;
    dispatchEvent(new Event('session'));
    notice('Saved.');
  };
  return el(
    'section',
    { class: 'narrow' },
    heading('Settings of the community'),
    el(
      'p',
      { class: 'muted' },
      'Public or private is not changed here. The short name of the community cannot change.'
    ),
    form(
      [
        { name: 'name', label: 'Name', value: community.name, required: true },
        {
          name: 'description',
          label: 'Description',
          type: 'textarea',
          rows: 5,
          value: community.description ?? '',
        },
        {
          name: 'locale',
          label: 'Locale',
          value: community.locale,
          hint: 'For example en, pt-BR.',
        },
        { name: 'country', label: 'Country', value: community.country ?? '' },
      ],
      save,
      'Save the settings'
    )
  );
}
