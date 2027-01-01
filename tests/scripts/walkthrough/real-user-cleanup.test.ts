/**
 * scripts/walkthrough/real-user.ts when a request fails halfway: the run
 * either repairs the copy or says exactly what is left. Every test makes a
 * write reach the server and then takes its answer away (a line that drops,
 * a 500, a 502 page of a gateway), and reads the real final state in the
 * database: what is left, and whether the typed password still signs in.
 */
import { mkdtemp, readdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Role } from '../../../scripts/walkthrough/real-user-run.js';
import { expectNothingPrivate } from './real-user-fixture.js';
import {
  LOSSES,
  calling,
  from,
  instead,
  lose,
  lostLine,
  neverSent,
  nth,
  runAs,
  secrets,
  standIn,
  typedPasswordStillWorks,
  type Match,
  type StandIn,
  type StandInOptions,
} from './real-user-harness.js';

const passwordChange = calling('POST', /^\/v2\/auth\/password$/);
const profile = calling('PATCH', /^\/v2\/auth\/me$/);
/**
 * The stand-in of these tests, without the filler stories: no test here
 * looks at a list, so a run reads a few pages and not a hundred.
 */
const light = (options: StandInOptions = {}): Promise<StandIn> =>
  standIn({ ...options, fixture: { fillers: 0, ...options.fixture } });
/** The import record of a run that was committed: it cannot be deleted. */
const keptImport =
  /import \d+ \(an import record and its csv file cannot be deleted\)/;
/** A step over two uploads says which of the two lost its answer (not when no answer came: the step broke off). */
const oneOfTwo = (status: number | undefined): string =>
  status === undefined ? '' : '1 of 2; ';
/** The whole "left behind" line of the summary. */
const leftBehind = (entries: string): RegExp =>
  new RegExp(`^left behind: ${entries}$`, 'm');

/** A stand-in with one request losing its answer, and a run as `role`. */
async function lostRun(
  role: Role,
  status: number | undefined,
  when: Match,
  options: StandInOptions = {}
) {
  const { server, run } = lose(status, when);
  const app = await light({ ...options, ...server });
  return { app, run: await runAs(app, role, run) };
}

/**
 * No story, place, speaker or account of the run is left. What is left of
 * its files a test counts on its own.
 */
const noRecords = {
  stories: [],
  places: [],
  speakers: [],
  users: [],
};

describe.each(LOSSES)(
  'a write that was stored, and whose answer is %s',
  (_name, status) => {
    it('the password: the change is found out, and the typed one is back at the end', async () => {
      const { app, run } = await lostRun(
        'viewer',
        status,
        nth(passwordChange, 1)
      );
      try {
        expect(run.output).toContain(
          lostLine('B04 change the password', 'POST /v2/auth/password', status)
        );
        expect(run.output).toContain(
          'cleanup put the password back: ok (POST /v2/auth/password 200)'
        );
        expect(run.output).toContain(
          'cleanup check the typed password: ok (POST /v2/auth/login 200)'
        );
        expect(run.output).toContain('password put back: yes');
        expect(run.output).not.toContain('PASSWORD NOT');
        expect(run.output).toMatch(/\nresult: failed\n?$/);
        expect(run.exitCode, run.output).toBe(1);
        expectNothingPrivate(run.output, app.extra);
        // The typed password is the one on the account.
        expect(await typedPasswordStillWorks(app, 'viewer')).toBe(true);
        expect((await app.extra.account('viewer')).passwordAlgorithm).toBe(
          'client-argon2id+sha256'
        );
      } finally {
        await app.close();
      }
    }, 120_000);

    it('the put-back: the typed password is proven in a new session', async () => {
      const { app, run } = await lostRun(
        'viewer',
        status,
        nth(passwordChange, 2)
      );
      try {
        expect(run.output).toContain(
          lostLine(
            'B04 put the password back',
            'POST /v2/auth/password',
            status
          )
        );
        expect(run.output).toContain(
          'cleanup check the typed password: ok (POST /v2/auth/login 200)'
        );
        expect(run.output).toContain('password put back: yes');
        expect(run.output).not.toContain('PASSWORD NOT');
        expect(run.output).toContain('left behind: nothing');
        expectNothingPrivate(run.output, app.extra);
        expect(await typedPasswordStillWorks(app, 'viewer')).toBe(true);
      } finally {
        await app.close();
      }
    }, 120_000);

    it('the display name: the name is put back', async () => {
      const { server, run } = lose(status, nth(profile, 1));
      const app = await light(server);
      try {
        const before = await app.extra.account('viewer');
        const result = await runAs(app, 'viewer', run);
        expect(result.output).toContain(
          lostLine('B02 change the display name', 'PATCH /v2/auth/me', status)
        );
        expect(result.output).toContain(
          'cleanup put the display name back: ok (PATCH /v2/auth/me 200)'
        );
        expect(result.output).toContain('left behind: nothing');
        expect(result.exitCode, result.output).toBe(1);
        expectNothingPrivate(result.output, app.extra);
        expect((await app.extra.account('viewer')).displayName).toBe(
          before.displayName
        );
      } finally {
        await app.close();
      }
    }, 120_000);

    it('the put-back of the display name: the profile is read to see that it is back', async () => {
      const { server, run } = lose(status, nth(profile, 2));
      const app = await light(server);
      try {
        const before = await app.extra.account('viewer');
        const result = await runAs(app, 'viewer', run);
        expect(result.output).toContain(
          lostLine('B02 put the display name back', 'PATCH /v2/auth/me', status)
        );
        expect(result.output).toContain(
          'cleanup put the display name back: ok (GET /v2/auth/me 200)'
        );
        expect(result.output).toContain('left behind: nothing');
        expectNothingPrivate(result.output, app.extra);
        expect((await app.extra.account('viewer')).displayName).toBe(
          before.displayName
        );
      } finally {
        await app.close();
      }
    }, 120_000);

    it('a user: the account is found by its name and disabled', async () => {
      const { app, run } = await lostRun(
        'admin',
        status,
        calling('POST', /^\/v2\/users$/),
        { adminRecoveryCode: true }
      );
      try {
        expect(run.output).toContain(
          lostLine('D02 create a user', 'POST /v2/users', status)
        );
        expect(run.output).toMatch(
          leftBehind(
            `${keptImport.source}, user \\d+ \\(disabled; a user cannot be deleted\\)`
          )
        );
        expect(run.exitCode, run.output).toBe(1);
        expectNothingPrivate(run.output, app.extra, secrets(app));
        // An account cannot be deleted: this one is disabled. Nothing else
        // of the run is there.
        const left = await app.extra.leftovers();
        expect(left.users).toHaveLength(1);
        expect(left.users[0]!.active).toBe(false);
        expect(left).toMatchObject({
          stories: [],
          places: [],
          speakers: [],
        });
        expect(left.files).toHaveLength(1);
      } finally {
        await app.close();
      }
    }, 120_000);

    it('an upload: the api lists no files, so the file is said to be unknown', async () => {
      const { app, run } = await lostRun(
        'editor',
        status,
        nth(calling('POST', /^\/v2\/media$/), 1)
      );
      try {
        expect(run.output).toContain(
          lostLine(
            'C10 add a photo and a name audio to the place',
            'POST /v2/media',
            status,
            oneOfTwo(status)
          )
        );
        expect(run.output).toMatch(
          leftBehind(
            `1 file unknown, name starts with the run id \\(the api lists no files\\), ${keptImport.source}`
          )
        );
        expect(run.exitCode, run.output).toBe(1);
        expect(run.output).not.toContain('result: done');
        expectNothingPrivate(run.output, app.extra);
        // The staged file is there, under a name that starts with the run
        // id; with the source file of the import that is all that is left.
        const left = await app.extra.leftovers();
        expect(left.files).toHaveLength(2);
        expect(left).toMatchObject(noRecords);
      } finally {
        await app.close();
      }
    }, 120_000);

    it('an attachment: it goes with the record of this run it was bound to', async () => {
      const { app, run } = await lostRun(
        'editor',
        status,
        nth(calling('POST', /^\/v2\/attachments$/), 1)
      );
      try {
        expect(run.output).toContain(
          lostLine(
            'C10 add a photo and a name audio to the place',
            'POST /v2/attachments',
            status,
            oneOfTwo(status)
          )
        );
        expect(run.output).toMatch(leftBehind(keptImport.source));
        expectNothingPrivate(run.output, app.extra);
        const left = await app.extra.leftovers();
        expect(left.files).toHaveLength(1);
        expect(left).toMatchObject(noRecords);
      } finally {
        await app.close();
      }
    }, 120_000);

    it('an import preview: the preview is found by its file name and discarded', async () => {
      const { app, run } = await lostRun(
        'editor',
        status,
        calling('POST', /^\/v2\/imports\/preview$/)
      );
      try {
        expect(run.output).toContain(
          lostLine(
            'C30 import places from a csv file',
            'POST /v2/imports/preview',
            status
          )
        );
        expect(run.output).toMatch(
          /^left behind: import \d+ \(discarded; an import record and its csv file cannot be deleted\)$/m
        );
        expect(run.exitCode, run.output).toBe(1);
        expectNothingPrivate(run.output, app.extra);
        const left = await app.extra.leftovers();
        expect(left.imports).toHaveLength(1);
        expect(left.imports[0]!.status).toBe('discarded');
        expect(left).toMatchObject(noRecords);
      } finally {
        await app.close();
      }
    }, 120_000);

    it('an import commit: the places it made are found and removed', async () => {
      const { app, run } = await lostRun(
        'editor',
        status,
        calling('POST', /^\/v2\/imports\/\d+\/commit$/)
      );
      try {
        expect(run.output).toContain(
          lostLine(
            'C31 commit the places import',
            'POST /v2/imports/:id/commit',
            status
          )
        );
        expect(run.output).toMatch(leftBehind(keptImport.source));
        expect(run.exitCode, run.output).toBe(1);
        expectNothingPrivate(run.output, app.extra);
        const left = await app.extra.leftovers();
        expect(left.imports).toHaveLength(1);
        expect(left.imports[0]!.status).toBe('committed');
        expect(left).toMatchObject(noRecords);
      } finally {
        await app.close();
      }
    }, 120_000);

    it('a delete: the record is read again, and seen to be gone', async () => {
      const { app, run } = await lostRun(
        'editor',
        status,
        calling('DELETE', /^\/v2\/stories\/\d+$/)
      );
      try {
        // A delete whose answer is a 5xx or missing is settled by reading
        // the record again.
        if (status === undefined)
          expect(run.output).toMatch(
            /^C06 delete the story: failed \((GET \/v2\/stories\/:id 404; )?no answer\)$/m
          );
        else
          expect(run.output).toContain(
            lostLine('C06 delete the story', 'DELETE /v2/stories/:id', status)
          );
        // The story is gone (it was read again). What the run made after the
        // story is still deleted by its own steps; the speaker, the place
        // and their files by the cleanup.
        expect(run.output).toMatch(
          /cleanup delete what this run created: ok \(stories 0, places 1, speakers 1, files 5\)/
        );
        expect(run.output).toMatch(leftBehind(keptImport.source));
        expectNothingPrivate(run.output, app.extra);
        const left = await app.extra.leftovers();
        expect(left.files).toHaveLength(1);
        expect(left).toMatchObject(noRecords);
      } finally {
        await app.close();
      }
    }, 120_000);
  }
);

describe('a write of each kind that was stored, and whose answer never came', () => {
  it.each([
    ['a story', /^\/v2\/stories$/, 1],
    ['a place', /^\/v2\/places$/, 1],
    ['a speaker', /^\/v2\/speakers$/, 1],
    ['the attachment of a speaker', /^\/v2\/attachments$/, 3],
    ['the attachment of a story', /^\/v2\/attachments$/, 4],
  ])(
    '%s: it is removed, and the run does not say that it is left',
    async (_name, path, which) => {
      const { app, run } = await lostRun(
        'editor',
        undefined,
        nth(calling('POST', path), which)
      );
      try {
        expect(run.output).toContain('no answer');
        expect(run.output).toMatch(
          /^cleanup delete what this run created: ok/m
        );
        expect(run.output).not.toContain('internal error');
        expect(run.output).toMatch(leftBehind(keptImport.source));
        expect(run.exitCode, run.output).toBe(1);
        expectNothingPrivate(run.output, app.extra);
        const left = await app.extra.leftovers();
        expect(left.files).toHaveLength(1);
        expect(left).toMatchObject(noRecords);
      } finally {
        await app.close();
      }
    },
    120_000
  );
});

describe('the password of the account', () => {
  it('is not said to be back on the word of a put-back that answered 200 and was not stored', async () => {
    // The put-back answers 200; the sign-in with the typed password then
    // answers 401, because the account still has the random password.
    const app = await light({
      answer: instead(nth(passwordChange, 2), () =>
        Response.json({ user: {} }, { status: 200 })
      ),
    });
    try {
      const run = await runAs(app, 'viewer');
      expect(run.output).toContain(
        'B04 put the password back: ok (POST /v2/auth/password 200)'
      );
      expect(run.output).toContain(
        'A06 sign in with the typed password: failed (POST /v2/auth/login 401)'
      );
      // The cleanup finds out which password the account has, puts the
      // typed one back itself, and proves it in a new session.
      expect(run.output).toContain(
        'cleanup put the password back: ok (POST /v2/auth/password 200)'
      );
      expect(run.output).toContain(
        'cleanup check the typed password: ok (POST /v2/auth/login 200)'
      );
      expect(run.output).toContain('password put back: yes');
      expect(run.output).not.toContain('PASSWORD NOT');
      expect(run.exitCode, run.output).toBe(1);
      expectNothingPrivate(run.output, app.extra);
      expect(await typedPasswordStillWorks(app, 'viewer')).toBe(true);
    } finally {
      await app.close();
    }
  }, 120_000);

  it('is still the typed one when the change never reached the server: nothing is put back', async () => {
    // The session of the run stays alive, and with it the typed password.
    const app = await light();
    try {
      const run = await runAs(app, 'viewer', {
        fetch: neverSent(passwordChange),
      });
      expect(run.output).toContain(
        'B04 change the password: failed (no answer)'
      );
      expect(run.output).not.toContain('cleanup put the password back');
      expect(run.output).toContain('password put back: yes');
      expect(run.output).not.toContain('PASSWORD NOT');
      expectNothingPrivate(run.output, app.extra);
      expect(await typedPasswordStillWorks(app, 'viewer')).toBe(true);
    } finally {
      await app.close();
    }
  }, 120_000);

  // Where the random password is kept: next to the codes file when one is
  // given, else in a new folder of its own.
  it.each([
    ['next to the codes file', true],
    ['in a new folder', false],
  ])(
    'is kept in a file, %s, when it can be put back neither way',
    async (_where, codesFile) => {
      const dir = await mkdtemp(join(tmpdir(), 'real-user-password-'));
      // Every request about the password after the first change answers 500.
      const app = await light({ plant: from(passwordChange, 2) });
      try {
        const run = await runAs(app, 'viewer', {
          ...(codesFile ? { codesFile: join(dir, 'codes.txt') } : {}),
        });
        expect(run.output).toContain('PASSWORD NOT CONFIRMED');
        expect(run.output).toContain('password put back: NO');
        expect(run.output).toMatch(
          /^the random password is in a new file \(mode 0600\) in the folder (.+)$/m
        );
        expect(run.output).toMatch(/\nresult: failed\n?$/);
        expect(run.exitCode, run.output).toBe(1);
        expectNothingPrivate(run.output, app.extra);
        // The typed password is not the one on the account; the one in the
        // file is, and it is nowhere in the output.
        expect(await typedPasswordStillWorks(app, 'viewer')).toBe(false);
        const folder = run.output.match(/in the folder (.+)$/m)![1]!;
        expect(folder.startsWith(dir)).toBe(codesFile);
        const file = join(folder, 'walkthrough-user-password.txt');
        expect((await stat(file)).mode & 0o777).toBe(0o600);
        const random = (await readFile(file, 'utf8')).trim();
        expect(random).toMatch(/^wt-/);
        expectNothingPrivate(run.output, app.extra, [random]);
      } finally {
        await app.close();
      }
    },
    120_000
  );
});

describe('one record that cannot be handled never stops the rest of the cleanup', () => {
  it('a delete without an answer: the other records are still removed, and the one that stays is named', async () => {
    // Ctrl+C after the story has its media: the cleanup does every delete.
    // The one of the story never reaches the server.
    const app = await light();
    try {
      const before = await app.extra.counts();
      const control = { stopping: false };
      const run = await runAs(app, 'editor', {
        control,
        fetch: neverSent(calling('DELETE', /^\/v2\/stories\/\d+$/)),
        onLine: (line) => {
          if (line.startsWith('C02 add two media files to the story: ok'))
            control.stopping = true;
        },
      });
      expect(run.interrupted, run.output).toBe(true);
      // The story stays, and with it its two media files. The speaker, the
      // place and their files are gone.
      expect(run.output).toMatch(
        /cleanup delete what this run created: failed \(stories 1 of 1, files 2 of 5; DELETE \/v2\/media\/:id 409; no answer\)/
      );
      expect(run.output).toMatch(
        /^left behind: story \d+, 2 files of this run \(a file has an id that is not a number, so it is not printed\)$/m
      );
      expect(run.exitCode, run.output).toBe(2);
      expectNothingPrivate(run.output, app.extra);
      const left = await app.extra.leftovers();
      expect(left.stories).toHaveLength(1);
      expect(left.files).toHaveLength(2);
      expect(left.places).toEqual([]);
      expect(left.speakers).toEqual([]);
      const after = await app.extra.counts();
      expect(after.places).toBe(before.places);
      expect(after.speakers).toBe(before.speakers);
    } finally {
      await app.close();
    }
  }, 240_000);

  it('a user that may still be active is named', async () => {
    const userPatched = calling('PATCH', /^\/v2\/users\/\d+$/);
    const app = await light({
      adminRecoveryCode: true,
      // The step of the run fails; the request of the cleanup never arrives.
      plant: nth(userPatched, 2),
    });
    try {
      const run = await runAs(app, 'admin', {
        fetch: neverSent(nth(userPatched, 3)),
      });
      expect(run.output).toContain(
        'D05 disable the user: failed (PATCH /v2/users/:id 500)'
      );
      expect(run.output).toMatch(
        /cleanup disable the users this run created: failed \(1 of 1; no answer\)/
      );
      expect(run.output).toMatch(
        /^left behind: user \d+ \(STILL ACTIVE: it could not be disabled\), import \d+ /m
      );
      expect(run.exitCode, run.output).toBe(1);
      expectNothingPrivate(run.output, app.extra, secrets(app));
      const left = await app.extra.leftovers();
      expect(left.users).toHaveLength(1);
      expect(left.users[0]!.active).toBe(true);
    } finally {
      await app.close();
    }
  }, 240_000);
});

describe('what a run deletes', () => {
  it('is never a real record with "Import" in its name, even when the server ignores the search', async () => {
    const app = await light({
      adminRecoveryCode: true,
      fixture: { placeCalledImport: true },
      // The server ignores `search`: every list is the whole community.
      answer: async (call, request, through) => {
        const url = new URL(request.url);
        if (
          call.method === 'GET' &&
          call.path === '/v2/places' &&
          url.searchParams.has('search')
        ) {
          url.searchParams.delete('search');
          return through(new Request(url, request));
        }
        return through();
      },
    });
    try {
      const before = await app.extra.counts();
      const run = await runAs(app, 'editor');
      expect(run.output).toContain(
        'C31 find the imported places: ok (2 of 2; GET /v2/places 200)'
      );
      expect(run.output).toContain(
        'C14 delete the imported places: ok (2 of 2; DELETE /v2/places/:id 204)'
      );
      // The two imported places are gone; the real one is still there.
      const after = await app.extra.counts();
      expect(after.places).toBe(before.places);
      expect((await app.extra.leftovers()).places).toEqual([]);
      // The searches of the read step see rows that do not hold the word.
      expect(run.exitCode, run.output).toBe(1);
      expectNothingPrivate(run.output, app.extra);
    } finally {
      await app.close();
    }
  }, 240_000);

  it('is never a record of the run whose name somebody else changed before the delete', async () => {
    // Right after the run read its own place back, that place is given a
    // name that does not start with the run id.
    let own: number | undefined;
    const app = await light({
      adminRecoveryCode: true,
      answer: async (call, _request, through) => {
        const reply = await through();
        if (call.method === 'POST' && call.path === '/v2/places') {
          const body = (await reply.clone().json()) as { data: { id: number } };
          own = body.data.id;
        } else if (
          own !== undefined &&
          call.method === 'GET' &&
          call.path === `/v2/places/${own}`
        ) {
          const id = own;
          own = undefined;
          await app.extra.rename(
            'place',
            id,
            `${app.extra.privateValues.tag} Renamedholm`
          );
        }
        return reply;
      },
    });
    try {
      const before = await app.extra.counts();
      const run = await runAs(app, 'editor');
      // The record itself is read just before its delete: by its name it is
      // no longer this run's, so it is left alone and named, with its files.
      expect(run.output).toContain(
        'C14 delete the place: failed (answer does not match)'
      );
      expect(run.output).toMatch(
        leftBehind(
          `place \\d+, 2 files of this run \\(a file has an id that is not a number, so it is not printed\\), ${keptImport.source}`
        )
      );
      expect(run.exitCode, run.output).toBe(1);
      expectNothingPrivate(run.output, app.extra);
      // The place is still there, under the other name.
      const after = await app.extra.counts();
      expect(after.places).toBe(before.places + 1);
      expect((await app.extra.leftovers()).places).toEqual([]);
    } finally {
      await app.close();
    }
  }, 240_000);
});

describe('a run whose cleanup cannot sign in', () => {
  it('does not end with done: what may be left is named, and the counts are not compared', async () => {
    // Every step of the run passes; then the server is gone.
    let logins = 0;
    let away = false;
    const app = await light({
      adminRecoveryCode: true,
      answer: async (call, _request, through) => {
        if (away)
          return Response.json(
            { error: 'Service unavailable' },
            { status: 503 }
          );
        const reply = await through();
        // The last request of the write phase: the sign-in with the typed password.
        if (
          call.method === 'POST' &&
          call.path === '/v2/auth/login' &&
          ++logins === 5
        )
          away = true;
        return reply;
      },
    });
    try {
      const run = await runAs(app, 'editor');
      expect(run.output).toContain(
        'cleanup could not sign in: nothing of this run was removed, and nothing was put back'
      );
      expect(run.output).toContain(
        'cleanup compare the counts: not possible here (the cleanup could not sign in)'
      );
      expect(run.output).toMatch(
        /^left behind: import \d+ \(the cleanup could not sign in\), the password of the account \(the cleanup could not sign in\)$/m
      );
      expect(run.output).toContain('PASSWORD NOT CONFIRMED');
      expect(run.output).not.toContain('result: done');
      expect(run.output).toMatch(/\nresult: failed\n?$/);
      expect(run.exitCode, run.output).toBe(1);
      expectNothingPrivate(run.output, app.extra, secrets(app));
    } finally {
      await app.close();
    }
  }, 240_000);
});

describe('recovery codes, which the api shows once', () => {
  const makeCodes = calling('POST', /^\/v2\/auth\/recovery-codes$/);
  const lost = /recovery codes LOST: the api made them, and nobody has them\./;
  const newSheet =
    /Sign in as this account and make recovery codes again: the api then gives a new sheet and sets the old one aside\. This command makes none on a next run, because the account has codes now\./;

  it('makes no code when the codes file cannot be made before', async () => {
    const app = await light();
    try {
      const dir = await mkdtemp(join(tmpdir(), 'real-user-codes-'));
      const before = await app.extra.counts();
      const run = await runAs(app, 'admin', {
        codesFile: join(dir, 'missing', 'codes.txt'),
      });
      expect(run.exitCode, run.output).toBe(2);
      expect(run.output).toMatch(/^refused: the codes file could not be made/m);
      expect(run.output).not.toContain('V07 make recovery codes');
      expect(run.output).toMatch(/\nresult: could not run\n?$/);
      expectNothingPrivate(run.output, app.extra, secrets(app));
      expect((await app.extra.counts()).loginCodes).toBe(before.loginCodes);
    } finally {
      await app.close();
    }
  }, 120_000);

  it.each(LOSSES)(
    'says the codes are active and lost when they were made and the answer is %s',
    async (_name, status) => {
      const dir = await mkdtemp(join(tmpdir(), 'real-user-codes-'));
      const { server, run } = lose(status, makeCodes);
      const app = await light(server);
      try {
        const before = await app.extra.counts();
        const result = await runAs(app, 'admin', {
          ...run,
          codesFile: join(dir, 'codes.txt'),
        });
        expect(result.output).toContain(
          lostLine(
            'V07 make recovery codes',
            'POST /v2/auth/recovery-codes',
            status
          )
        );
        expect(result.output).toMatch(lost);
        expect(result.output).toMatch(newSheet);
        expect(result.exitCode, result.output).toBe(2);
        expect(result.output).toMatch(/\nresult: could not run\n?$/);
        expectNothingPrivate(result.output, app.extra, secrets(app));
        // The codes are active on the account, and were never written down.
        expect((await app.extra.counts()).loginCodes).toBe(
          before.loginCodes + 10
        );
        expect(await readdir(dir)).toEqual([]);
      } finally {
        await app.close();
      }
    },
    120_000
  );

  it('says the same when the codes were made and could not be written to the file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'real-user-codes-'));
    const codes: string[] = [];
    const app = await light({
      // Keeps the codes of the answer, to prove that they reach no output.
      answer: async (call, _request, through) => {
        const reply = await through();
        if (makeCodes(call) && reply.status === 201) {
          const body = (await reply.clone().json()) as {
            data: { codes: string[] };
          };
          codes.push(...body.data.codes);
        }
        return reply;
      },
    });
    try {
      const before = await app.extra.counts();
      const run = await runAs(app, 'admin', {
        codesFile: join(dir, 'codes.txt'),
        writeCodes: () => {
          throw new Error('no space left on the device');
        },
      });
      expect(codes).toHaveLength(10);
      expect(run.output).toContain(
        'V07 make recovery codes: failed (internal error)'
      );
      expect(run.output).toMatch(lost);
      expect(run.output).toMatch(newSheet);
      expect(run.exitCode, run.output).toBe(2);
      expect((await app.extra.counts()).loginCodes).toBe(
        before.loginCodes + 10
      );
      expect(await readdir(dir)).toEqual([]);
      expectNothingPrivate(run.output, app.extra, [...secrets(app), ...codes]);
    } finally {
      await app.close();
    }
  }, 120_000);

  it('says that no code was made when the request never reached the server', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'real-user-codes-'));
    const app = await light();
    try {
      const before = await app.extra.counts();
      const run = await runAs(app, 'admin', {
        codesFile: join(dir, 'codes.txt'),
        fetch: neverSent(makeCodes),
      });
      expect(run.output).toContain(
        'V07 make recovery codes: failed (no answer)'
      );
      expect(run.output).toMatch(
        /^no recovery code was made: the account holds none\. /m
      );
      expect(run.output).not.toContain('recovery codes LOST');
      expect(run.exitCode, run.output).toBe(2);
      expect((await app.extra.counts()).loginCodes).toBe(before.loginCodes);
      expect(await readdir(dir)).toEqual([]);
      expectNothingPrivate(run.output, app.extra, secrets(app));
    } finally {
      await app.close();
    }
  }, 120_000);
});

describe('what a run says about itself', () => {
  it('fails when the stored password was not upgraded', async () => {
    let signOuts = 0;
    const app = await light({
      answer: async (call, _request, through) => {
        const reply = await through();
        // After the first sign-in and its sign-out, what that sign-in stored
        // is undone: the account has its V1 password again, so the second
        // sign-in is still a V1 sign-in.
        if (
          call.method === 'POST' &&
          call.path === '/v2/auth/logout' &&
          ++signOuts === 1
        )
          await app.extra.revertUpgrade('viewer');
        return reply;
      },
    });
    try {
      const run = await runAs(app, 'viewer');
      expect(run.output).toContain('upgraded: no');
      expect(run.output).toContain(
        'A06 sign in again: failed (answer does not match)'
      );
      expect(run.output).toContain(
        'the stored password was not upgraded: the second sign-in was still with the V1 password'
      );
      expect(run.output).not.toContain('result: done');
      expect(run.exitCode, run.output).toBe(1);
      expectNothingPrivate(run.output, app.extra);
    } finally {
      await app.close();
    }
  }, 120_000);

  it('names an import whose status it could not read in the cleanup', async () => {
    const readImport = calling('GET', /^\/v2\/imports\/\d+$/);
    const app = await light({
      adminRecoveryCode: true,
      // The run reads the preview once; the read of the cleanup fails.
      answer: instead(nth(readImport, 2), () =>
        Response.json({ error: 'Service unavailable' }, { status: 500 })
      ),
    });
    try {
      const run = await runAs(app, 'editor');
      expect(run.output).toContain(
        'cleanup delete what this run created: failed (imports 1 of 1; GET /v2/imports/:id 500)'
      );
      expect(run.output).toMatch(
        /^left behind: import \d+ \(its end is not known\)$/m
      );
      expect(run.output).not.toContain('result: done');
      expect(run.exitCode, run.output).toBe(1);
      expectNothingPrivate(run.output, app.extra);
      // The import was committed in the run: its record is all there is.
      const left = await app.extra.leftovers();
      expect(left.imports).toHaveLength(1);
      expect(left.imports[0]!.status).toBe('committed');
      expect(left).toMatchObject(noRecords);
    } finally {
      await app.close();
    }
  }, 240_000);
});

describe('a display name the api would not store back as it is', () => {
  it('is not changed at all, and the step says why', async () => {
    const app = await light();
    try {
      // The migration keeps outer spaces; the api trims what it stores.
      const name = `${app.extra.privateValues.tag} Ana `;
      await app.extra.setDisplayName('editor', name);
      const run = await runAs(app, 'editor');
      expect(run.output).toContain(
        'B02 change the display name: not possible here (the api would not store the display name back as it is)'
      );
      expect(run.output).not.toContain('B02 read the profile back: ok');
      expect(run.exitCode, run.output).toBe(0);
      expect(run.output).toMatch(/\nresult: done\n?$/);
      expectNothingPrivate(run.output, app.extra);
      expect((await app.extra.account('editor')).displayName).toBe(name);
    } finally {
      await app.close();
    }
  }, 120_000);
});
