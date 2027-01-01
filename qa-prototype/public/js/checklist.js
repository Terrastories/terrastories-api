/**
 * The checklist: short tasks for the role that is signed in, with "works",
 * "problem" and a note. The answers are the only thing the page keeps in
 * localStorage. The copy holds the fixed texts, the date, the role, the
 * address of the page, the browser and the errors of the API: no title and no
 * name of the community, unless a person writes one in a note.
 */
import { recentErrors } from './api.js';
import { button, copyButton, el } from './dom.js';
import { session } from './session.js';

const KEY = 'qa-prototype-checklist';
const CHOICES = [
  ['works', 'Works'],
  ['problem', 'Problem'],
];

const editor = [
  'Sign in. The lists of stories, places and speakers have a "New" button.',
  'Make a place with a latitude and a longitude: it appears on the map.',
  'Make a place without coordinates: it is in the list of places, not on the map.',
  'Give a place only a latitude (or only a longitude): the API refuses it and the page shows the error.',
  'Make a speaker with a photo and a birthplace.',
  'Make a story with a place and a speaker, audience "Editors".',
  'Add a picture, an audio file and a video to the story. Play the audio and the video.',
  'Remove a picture from a story: it asks first, then the picture is gone.',
  'Change the audience of a story to Public, to Members and to Editors: the badge follows.',
  'Change the text of a story and save. Open the story again: the change is there.',
  'Put <img src=x onerror=alert(1)> in the title of a story: the page shows it as text and nothing runs.',
  'Search places and speakers for a story, add them, remove one: the story follows.',
  'Upload a file the API refuses (a text file, or a picture over 10 MB): you see its status and error, and nothing is attached.',
  'Choose a file over 90 MB: the page says that it does not send it.',
  'Search a place or a speaker that does not exist: the list says that nothing matches.',
  'Press "More" on each list: older rows come, and none comes twice.',
  'You see no page for users and no page for the settings of the community.',
  'Your list has stories of the three audiences. Open one of each.',
];

/** What each role checks, in plain words. */
export const TASKS = {
  viewer: [
    'Sign in with your password. You land on the list of stories.',
    'Press "More" on the list of stories: older stories appear below.',
    'Search the list (a word of a title), choose a filter and a sort: the list follows.',
    'Open a story: you see its text, language, topic, places and speakers.',
    'Open a story and play its audio (and its video where there is one).',
    'Open the map and click a place: its page opens. A place without coordinates is in the list only.',
    'Every story shows "Public" as its audience: none shows "Members" or "Editors".',
    'Change the number in the address of a story (…/#/stories/5) to reach a story of a stricter audience: the page shows an error, not the story. You see no button to edit or delete a story, a place or a speaker, and no page for users.',
  ],
  member: [
    'Sign in with your password. You land on the list of stories.',
    'Press "More" on the list of stories: older stories appear below.',
    'Search the list (a word of a title), choose a filter and a sort: the list follows.',
    'Open a story: you see its text, language, topic, places and speakers. Play its audio (and its video where there is one).',
    'Open the map and click a place: its page opens. A place without coordinates is in the list only.',
    'You see no button to edit or delete a story, a place or a speaker, and no page for users or for the settings.',
    'Stories show "Public" or "Members" as their audience: none shows "Editors".',
    'Change the number in the address of a story to reach a story for editors only: the page shows an error, not the story.',
  ],
  editor,
  admin: [
    'Sign in as admin. If the API asks for recovery codes first, nothing else opens until you show them: they show once, with a copy button.',
    ...editor.slice(0, 16),
    'The list of users follows the pages of the API ("More").',
    'Make a user with a role: its one-time code shows once, with a copy button.',
    'In a private window, sign in with that code and a new password: you are that user.',
    'Change the role of a user and save: after their next sign-in they see what the new role allows.',
    'Disable a user: their next sign-in is refused. Enable them again: sign-in works.',
    'Ask for a new code for a user and sign in with it in the private window: it works once. A second time the API refuses it.',
    'Change the description, the country or the locale of the community and save. Open the settings again: the change is there. Public or private is not on the page.',
  ],
};

const read = () => {
  try {
    return JSON.parse(localStorage.getItem(KEY)) ?? {};
  } catch {
    return {};
  }
};
const keep = (all) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // The browser keeps nothing (a private window): the answers stay on the page.
  }
};

/** The text a person sends: no title and no name of the community. */
function result(role, tasks, answers) {
  const lines = [
    `QA checklist — ${new Date().toISOString()}`,
    `Role: ${role}`,
    `Page: ${location.origin}${location.pathname}${location.hash}`,
    `Browser: ${navigator.userAgent}`,
    '',
  ];
  tasks.forEach((task, at) => {
    const { answer, note } = answers[task] ?? {};
    const state =
      answer === 'problem'
        ? 'PROBLEM'
        : answer === 'works'
          ? 'works'
          : 'not answered';
    lines.push(
      `${at + 1}. ${state}${note ? ` — note: ${note}` : ''}`,
      `   ${task}`
    );
  });
  const errors = recentErrors();
  lines.push(
    '',
    'Last errors of the API (method, path without the query, status):',
    ...(errors.length
      ? errors.map(
          (error) =>
            `${error.method} ${error.path} ${error.status || 'no answer'}`
        )
      : ['none'])
  );
  return lines.join('\n');
}

/** Opens the panel with the tasks of the role that is signed in. */
export function open() {
  const box = document.querySelector('#checklist');
  const role = session.user?.role ?? 'signed out';
  const tasks = TASKS[role] ?? [];
  const all = read();
  const answers = all[role] ?? {};
  const out = el('textarea', {
    id: 'checklist-result',
    class: 'result',
    rows: 12,
    readOnly: true,
  });
  const keepAnswers = () => {
    all[role] = answers;
    keep(all);
    out.value = result(role, tasks, answers);
  };
  const rows = tasks.map((task, at) => {
    const note = el('input', {
      type: 'text',
      id: `note-${at}`,
      value: answers[task]?.note ?? '',
      oninput: () => {
        answers[task] = { ...answers[task], note: note.value };
        keepAnswers();
      },
    });
    return el(
      'fieldset',
      { class: 'task' },
      el('legend', {}, `${at + 1}. ${task}`),
      el(
        'div',
        { class: 'answer' },
        CHOICES.map(([value, label]) =>
          el(
            'label',
            {},
            el('input', {
              type: 'radio',
              name: `task-${at}`,
              value,
              checked: answers[task]?.answer === value,
              onchange: () => {
                answers[task] = { answer: value, note: note.value };
                keepAnswers();
              },
            }),
            label
          )
        ),
        el('label', { class: 'note' }, 'Note', note)
      )
    );
  });
  out.value = result(role, tasks, answers);
  box.replaceChildren(
    el(
      'button',
      {
        type: 'button',
        class: 'close',
        'aria-label': 'Close the checklist',
        onclick: () => box.close(),
      },
      '×'
    ),
    el('h2', {}, `Checklist — ${role}`),
    el(
      'p',
      { class: 'muted' },
      `${tasks.length} tasks. The answers stay in this browser only. The copy holds no title and no name of the community: write none in a note.`
    ),
    ...rows,
    el('h3', {}, 'Result'),
    out,
    el(
      'p',
      { class: 'actions' },
      copyButton(() => out.value, 'Copy the result'),
      button('Clear the answers', clear)
    )
  );
  box.showModal();

  function clear() {
    if (!confirm('Clear every answer and every note of this checklist?'))
      return;
    delete all[role];
    keep(all);
    box.close();
    open();
  }
}
