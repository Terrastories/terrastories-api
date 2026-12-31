/**
 * scripts/staging/served-copy.ts: proof that the Worker serves the copy of one
 * refresh day, before a secret is sent to it. Wrangler is a stand-in.
 */
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  activeVersionId,
  assertVersionBindsCopy,
  lastDeployOrigins,
} from '../../scripts/staging/guards.js';
import {
  assertServesCopy,
  wranglerIn,
} from '../../scripts/staging/served-copy.js';
import {
  ADDRESS,
  VERSION,
  d1Id,
  deployEntry,
  liveViewAnswer,
  statusAnswer,
  uuid,
  viewAnswer,
  writeCopy,
} from './staging-served-copy.fixtures.js';

const DAY = '20270115';
const OTHER = '20270122';
const ACCOUNT = 'a'.repeat(32);
const COPY = { d1: d1Id(DAY), bucket: 'terrastories-staging-media-' + DAY };

describe('lastDeployOrigins', () => {
  const session = JSON.stringify({ type: 'wrangler-session', version: 1 });

  it('takes the https targets of the last deploy entry', () => {
    const text =
      deployEntry(['https://old.example.workers.dev']) +
      session +
      '\n' +
      deployEntry([ADDRESS, 'schedule: 0 * * * *']) +
      session +
      '\n';
    expect(lastDeployOrigins(text)).toEqual([ADDRESS]);
  });

  it('refuses what it cannot read', () => {
    for (const text of [
      '',
      session + '\n',
      'not JSON\n',
      deployEntry() + '{"type":"depl',
      deployEntry(undefined).replace('targets', 'urls'),
      deployEntry([]),
      deployEntry(['schedule: 0 * * * *']),
      deployEntry([{ url: ADDRESS }]),
      deployEntry() + deployEntry(null),
    ])
      expect(() => lastDeployOrigins(text), text).toThrow(/^refused: /);
  });

  it('says to move the record away when a line is broken', () => {
    expect(() => lastDeployOrigins('{"type":"depl\n' + deployEntry())).toThrow(
      /move the record away and deploy this copy again$/
    );
  });
});

describe('activeVersionId', () => {
  it('takes the one version with all the traffic', () => {
    expect(activeVersionId(statusAnswer())).toBe(VERSION);
  });

  it('refuses a split, a missing version and other shapes', () => {
    for (const text of [
      'not JSON',
      'null',
      '{}',
      statusAnswer([]),
      statusAnswer([{ version_id: VERSION, percentage: 90 }]),
      statusAnswer([
        { version_id: VERSION, percentage: 100 },
        { version_id: uuid('e'), percentage: 0 },
      ]),
      statusAnswer([{ percentage: 100 }]),
      statusAnswer([{ version_id: '--help', percentage: 100 }]),
    ])
      expect(() => activeVersionId(text), text).toThrow(/^refused: /);
  });
});

describe('assertVersionBindsCopy', () => {
  const d1 = { type: 'd1', name: 'DB', id: d1Id(DAY) };
  const media = { type: 'r2_bucket', name: 'MEDIA', bucket_name: COPY.bucket };

  it('accepts the database and the bucket of the copy', () => {
    expect(() => assertVersionBindsCopy(viewAnswer(DAY), COPY)).not.toThrow();
    expect(() =>
      assertVersionBindsCopy(liveViewAnswer(DAY), COPY)
    ).not.toThrow();
  });

  it('refuses another copy, a missing binding and other shapes', () => {
    for (const text of [
      'not JSON',
      'null',
      '{}',
      viewAnswer(OTHER),
      viewAnswer(DAY, []),
      viewAnswer(DAY, [d1]),
      viewAnswer(DAY, [media]),
      viewAnswer(DAY, [d1, { ...media, bucket_name: 'another' }]),
      viewAnswer(DAY, [{ ...d1, id: uuid('e') }, media]),
      viewAnswer(DAY, [{ ...d1, database_id: uuid('e') }, media]),
      viewAnswer(DAY, [d1, d1, media]),
    ])
      expect(() => assertVersionBindsCopy(text, COPY), text).toThrow(
        /^refused: /
      );
  });
});

describe('wranglerIn', () => {
  it('keeps every WT_ variable from wrangler, and passes the others', () => {
    const bin = mkdtempSync(join(tmpdir(), 'served-copy-bin-'));
    // A stand-in for npx that prints the names of its variables.
    writeFileSync(
      join(bin, 'npx'),
      `#!${process.execPath}\nconsole.log(Object.keys(process.env).join('\\n'))`,
      { mode: 0o755 }
    );
    const names = wranglerIn(bin, {
      PATH: bin,
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      WT_SUPER_PASSWORD: 'x',
      WT_SUPER_CODE: 'x',
      WT_SUPER_IDENTIFIER: 'x',
      WT_D1: '1',
    })(['whoami']).split('\n');
    expect(names).toContain('CLOUDFLARE_ACCOUNT_ID');
    expect(names.filter((name) => name.startsWith('WT_'))).toEqual([]);
  });
});

describe('assertServesCopy', () => {
  function world(served = DAY) {
    const root = mkdtempSync(join(tmpdir(), 'served-copy-'));
    writeCopy(root, DAY);
    const calls: string[] = [];
    const answers: Record<string, string> = {
      whoami: `Account ${ACCOUNT}`,
      deployments: statusAnswer(),
      versions: viewAnswer(served),
    };
    const check = (url = ADDRESS, day = DAY) =>
      assertServesCopy({
        root,
        day,
        url,
        env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
        wrangler: (args) => {
          calls.push(args.join(' '));
          return answers[args[0]!]!;
        },
      });
    return { root, calls, answers, check };
  }

  it('gives the origin when the Worker serves the copy, asked in this order', () => {
    const { root, calls, check } = world();
    expect(check(ADDRESS + '/')).toBe(ADDRESS);
    const config = join(root, `wrangler.refresh-${DAY}.jsonc`);
    expect(calls).toEqual([
      `whoami --env staging --config ${config}`,
      `deployments status --env staging --config ${config} --json`,
      `versions view ${VERSION} --env staging --config ${config} --json`,
    ]);
  });

  it('refuses when the Worker serves another copy', () => {
    expect(() => world(OTHER).check()).toThrow(
      `refused: the Worker does not serve the copy of refresh ${DAY}`
    );
  });

  it('refuses another address before it calls wrangler', () => {
    for (const url of [
      'https://terrastories-staging-api.other.workers.dev',
      'http://terrastories-staging-api.example.workers.dev',
      ADDRESS + ':8443',
      ADDRESS + '/path',
      ADDRESS + '?x=1',
      'https://user@terrastories-staging-api.example.workers.dev',
      'not a url',
    ]) {
      const { calls, check } = world();
      expect(() => check(url), url).toThrow(/^refused: STAGING_URL /);
      expect(calls, url).toEqual([]);
    }
  });

  it('refuses a day without a config or a deploy, and another account', () => {
    const noDeploy = world();
    unlinkSync(join(noDeploy.root, `wrangler.refresh-${DAY}.deploy.ndjson`));
    expect(() => noDeploy.check()).toThrow(/no record of a deploy/);
    expect(() => world().check(ADDRESS, OTHER)).toThrow(/is missing/);
    expect(() => world().check(ADDRESS, '../x')).toThrow(/YYYYMMDD/);

    const account = world();
    account.answers.whoami = 'Account ' + 'b'.repeat(32);
    expect(() => account.check()).toThrow(/^refused: /);
    expect(account.calls).toEqual([
      `whoami --env staging --config ${join(account.root, `wrangler.refresh-${DAY}.jsonc`)}`,
    ]);
  });

  it('refuses a config of another account before any wrangler call', () => {
    const { root, calls, check } = world();
    const path = join(root, `wrangler.refresh-${DAY}.jsonc`);
    const config = JSON.parse(readFileSync(path, 'utf8')) as {
      env: { staging: { account_id?: string } };
    };
    config.env.staging.account_id = 'b'.repeat(32);
    writeFileSync(path, JSON.stringify(config));
    expect(() => check()).toThrow(/another account/);
    expect(calls).toEqual([]);
  });

  it("refuses a config that does not name the day's copy", () => {
    const { root, calls, check } = world();
    writeFileSync(
      join(root, `wrangler.refresh-${DAY}.jsonc`),
      'ZZSECRET is not JSON'
    );
    expect(() => check()).toThrow(/^refused: (?!.*ZZSECRET)/);
    expect(calls).toEqual([]);
  });
});
