/**
 * The line writer of `npm run walkthrough:user`. An agent reads the output,
 * so a line is made only of: an interaction id of the handoff, fixed English
 * text in lower case, the route with ":id", an HTTP status, an error code or
 * a content type this writer knows, counts and numeric ids. Whatever the
 * server answers as text (a name, a title, a search word, a file name) has
 * no way into a line: a step hands over numbers, and words only through the
 * functions of this module.
 *
 * One line per step:
 *
 *   B09 filter stories by place: ok (3 of 104; GET /v2/stories 200)
 *   C02 try to create a story: not allowed for this role (POST /v2/stories 403)
 *   C10 create a place: not possible here (a viewer cannot write)
 *   B10 open every story page: failed (2 of 104; GET /v2/stories/:id 404)
 */
import { ROW_IDS } from './coverage.js';
import { NoAnswer, RouteRefused, type CallInfo } from './real-user-client.js';

export type Outcome = 'ok' | 'failed' | 'not allowed' | 'not possible';

/** Why a step could not run. Each one is a fixed sentence. */
export const REASONS = [
  '--read-only',
  'a viewer cannot write',
  'a member cannot write',
  'an editor cannot write',
  'only an admin may',
  'an earlier step failed',
  'an earlier step was not possible',
  'no stories',
  'no places',
  'no speakers',
  'no media',
  'nothing to filter',
  'no place with coordinates',
  'no map settings saved yet',
  'no start count',
  'the daily import limit of this target',
  'the cleanup could not sign in',
  'the api would not store the display name back as it is',
] as const;
export type Reason = (typeof REASONS)[number];
const REASON_SET: ReadonlySet<string> = new Set(REASONS);

/** What a step counts, and how the output says more than one. */
const NOUNS = {
  story: 'stories',
  place: 'places',
  speaker: 'speakers',
  point: 'points',
  file: 'files',
  user: 'users',
  entry: 'entries',
  result: 'results',
  import: 'imports',
  session: 'sessions',
  community: 'communities',
  attachment: 'attachments',
} as const;
export type Noun = keyof typeof NOUNS;

/** What a media file is to its record: the role the API gives it. */
export const MEDIA_ROLES = new Set([
  'story_media',
  'place_photo',
  'place_name_audio',
  'speaker_photo',
  'user_photo',
  'community_display_image',
  'community_background_image',
  'sponsor_logo',
  'static_map',
]);

/** How many items of one failed step the output names. */
const ITEMS_NAMED = 8;

/** The error codes the API sends and the output may name. */
const CODES = new Set([
  'recovery_codes_required',
  'validation_error',
  'secret_token_rejected',
  'conflict',
  'last_admin',
  'd1_daily_import_limit',
  'd1_budget_exceeded',
  'too_many_open_previews',
  'import_not_committable',
  'import_commit_failed',
  'import_media_must_be_staged',
  'import_referenced_media_unavailable',
  'import_storage_unavailable',
  'upload_completion_pending',
]);

/** The content types the API serves, as the output may name them. */
const TYPES: Record<string, string> = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/webp': 'image/webp',
  'image/gif': 'image/gif',
  'image/tiff': 'image/tiff',
  'image/heic': 'image/heic',
  'image/heif': 'image/heif',
  'audio/mpeg': 'audio/mp3',
  'audio/mp3': 'audio/mp3',
  'audio/wav': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/ogg': 'audio/ogg',
  'audio/m4a': 'audio/m4a',
  'audio/aac': 'audio/aac',
  'audio/vnd.dlna.adts': 'audio/aac',
  'audio/x-aac': 'audio/aac',
  'audio/flac': 'audio/flac',
  'audio/x-flac': 'audio/flac',
  'video/webm': 'video/webm',
  'video/mp4': 'video/mp4',
  'video/quicktime': 'video/quicktime',
  'video/ogg': 'video/ogg',
  'application/pdf': 'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    'docx',
  'application/octet-stream': 'application/octet-stream',
};

/** A code the output may name; any other value is "code", none is "". */
export function knownCode(code: unknown): string {
  if (code === undefined || code === null || code === '') return '';
  return typeof code === 'string' && CODES.has(code) ? code : 'code';
}

/** A content type the output may name; any other is "other", none is "". */
export function knownType(header: unknown): string {
  if (typeof header !== 'string' || header === '') return '';
  const type = header.split(';')[0]!.trim().toLowerCase();
  return TYPES[type] ?? 'other';
}

/** Ctrl+C or SIGTERM: no further step starts. */
export class Interrupted extends Error {
  constructor() {
    super('interrupted: no further steps');
    this.name = 'Interrupted';
  }
}

function number(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    throw new Error('a count is a number that is not negative');
  return value;
}

function nounOf(noun: Noun): string {
  if (!(noun in NOUNS)) throw new Error('unknown noun');
  return NOUNS[noun];
}

/** "1 story" or "2 stories". */
export const counted = (noun: Noun, n: number): string =>
  `${number(n)} ${n === 1 ? noun : nounOf(noun)}`;

/** "METHOD /route/:id STATUS CODE", or less when less is known. */
function callOf(info: CallInfo): string {
  return [
    info.method,
    info.route,
    info.status === undefined ? '' : String(info.status),
    info.code ? knownCode(info.code) : '',
  ]
    .filter(Boolean)
    .join(' ');
}

export interface StepResult<T> {
  id: string;
  say: string;
  outcome: Outcome;
  line: string;
  value: T | undefined;
}

/** What one step did. A step body calls its functions; nothing else writes. */
export class Step {
  outcome: Outcome = 'ok';
  private reason?: string;
  private note?: string;
  /** A count on its own, printed when the step is ok. */
  private plain?: number;
  /** How many items the step is about. */
  private overall?: number;
  private failedCount?: number;
  private details: string[] = [];
  private measures: string[] = [];
  private last?: CallInfo;
  private failing?: CallInfo;
  private statuses = new Map<number, number>();
  private mismatched = false;
  /** How many items of the step were named, and the lines that name them. */
  named = 0;
  readonly items: string[] = [];
  /** The class of an error that broke the step from inside (a fixed name). */
  crashedWith = '';

  constructor(
    private readonly report: Report,
    readonly id: string
  ) {}

  /** Throws Interrupted once Ctrl+C or SIGTERM is pending. */
  check(): void {
    this.report.check();
  }

  /** The output learns of a request and its answer. */
  saw(info: CallInfo): void {
    // A route is one of the allowlist: lower case, static or ":id". A real
    // path (with an id, a name, a file id) is refused here.
    if (
      !info ||
      !/^[A-Z]*$/.test(info.method ?? '') ||
      !/^\/[a-z0-9/:.-]*$/.test(info.route ?? '') ||
      (info.status !== undefined &&
        (typeof info.status !== 'number' || !Number.isInteger(info.status))) ||
      (info.code !== undefined && typeof info.code !== 'string')
    )
      throw new Error(
        'a request is named by its method, its route and a status'
      );
    this.last = info;
  }

  /**
   * Records a request whose answer was not the expected one: the step
   * failed, whoever ends it.
   */
  bad(info: CallInfo | undefined): void {
    this.outcome = 'failed';
    if (!info || info.status === undefined) {
      this.mismatched = true;
      return;
    }
    this.statuses.set(info.status, (this.statuses.get(info.status) ?? 0) + 1);
    this.failing ??= info;
  }

  /** Records that an answer did not hold what it should: the step failed. */
  mismatch(): void {
    this.outcome = 'failed';
    this.mismatched = true;
  }

  /** True, or records that the answer did not hold what it should. */
  that(condition: boolean): boolean {
    if (!condition) this.mismatch();
    return condition;
  }

  /**
   * True when the answer has one of the statuses; anything else records the
   * request as failing.
   */
  expect(
    reply: { status: number } | undefined,
    statuses: number | number[]
  ): boolean {
    const wanted = Array.isArray(statuses) ? statuses : [statuses];
    if (reply && wanted.includes(reply.status)) return true;
    const fallback: CallInfo = reply
      ? { method: '', route: '', status: reply.status }
      : { method: '', route: '' };
    this.bad(this.last ?? fallback);
    return false;
  }

  /** How many items the step is about. */
  total(n: number): void {
    this.overall = number(n);
  }

  /** A count, or a part of a total. */
  count(n: number, of?: number): void {
    if (of === undefined) {
      this.plain = number(n);
      this.overall ??= n;
      return;
    }
    this.details.push(`${number(n)} of ${number(of)}`);
  }

  /** How many rows a read gave, and over how many pages. */
  list(noun: Noun, n: number, pages?: number): void {
    const many = n === 1 ? noun : nounOf(noun);
    this.details.push(
      `${number(n)} ${many}` +
        (pages === undefined
          ? ''
          : number(pages) === 1
            ? ', 1 page'
            : `, ${pages} pages`)
    );
  }

  /** A number of rows, and the number there was before the run. The numbers
   * of one step are printed together, with a comma between them. */
  of(noun: Noun, n: number, was?: number): void {
    this.measures.push(
      `${nounOf(noun)} ${number(n)}${was === undefined ? '' : ` of ${number(was)}`}`
    );
  }

  readonly end = {
    /** The API refused it, as it must for this role. */
    notAllowed: (): void => {
      this.outcome = 'not allowed';
    },
    notPossible: (reason: Reason): void => {
      if (!REASON_SET.has(reason)) throw new Error('unknown reason');
      // A failure that already happened is not undone by a missing option.
      if (this.outcome === 'ok') {
        this.outcome = 'not possible';
        this.reason = reason;
      }
    },
    failed: (n?: number): void => {
      this.outcome = 'failed';
      if (n !== undefined) this.failedCount = number(n);
    },
    /** A failure of the run itself, in one fixed sentence. */
    crashed: (
      note: 'no answer' | 'refused by the route allowlist' | 'internal error'
    ): void => {
      this.outcome = 'failed';
      this.note = note;
    },
  };

  /** The one line of the step. */
  line(say: string): string {
    const head = `${this.id} ${say}: `;
    const parts = [...this.details];
    if (this.outcome === 'not possible')
      return `${head}not possible here (${this.reason})`;
    if (this.outcome === 'not allowed')
      return `${head}not allowed for this role${this.last ? ` (${callOf(this.last)})` : ''}`;
    // Counts of rows go together, with a comma; then the request is not named.
    const counted = this.measures.length > 0;
    if (counted) parts.push(this.measures.join(', '));
    if (this.outcome === 'ok') {
      if (this.plain !== undefined) parts.push(String(this.plain));
      if (this.last && !counted) parts.push(callOf(this.last));
      return `${head}ok${parts.length ? ` (${parts.join('; ')})` : ''}`;
    }
    // failed
    if (this.failedCount !== undefined)
      parts.unshift(
        this.overall === undefined
          ? String(this.failedCount)
          : `${this.failedCount} of ${this.overall}`
      );
    const tally = [...this.statuses].map(([status, n]) => `${status} x${n}`);
    if (tally.length > 1) parts.push(tally.join(', '));
    const shown = this.failing ?? this.last;
    if (
      !this.note &&
      !counted &&
      this.statuses.size === 0 &&
      (this.mismatched || !shown || (shown.status ?? 0) < 400)
    )
      parts.push('answer does not match');
    // The request is named when it answered an error (a step that read a
    // wrong answer names the step, not the record).
    if (
      shown &&
      (this.statuses.size > 0 || (shown.status ?? 0) >= 400 || !shown.status)
    )
      parts.push(callOf(shown));
    if (this.note)
      parts.push(
        this.crashedWith ? `${this.note} (${this.crashedWith})` : this.note
      );
    return `${head}failed${parts.length ? ` (${parts.join('; ')})` : ''}`;
  }
}

/** The class of an error when that is a plain name (TypeError); "" for a
 * plain Error, and for anything else (a message may hold anything). */
function errorName(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return /^[A-Z][A-Za-z]{0,40}$/.test(name) && name !== 'Error' ? name : '';
}

export interface Totals {
  ok: number;
  failed: number;
  notAllowed: number;
  notPossible: number;
}

const COUNTED: Record<Outcome, keyof Totals> = {
  ok: 'ok',
  failed: 'failed',
  'not allowed': 'notAllowed',
  'not possible': 'notPossible',
};

export class Report {
  readonly lines: string[] = [];
  readonly results: Array<StepResult<unknown>> = [];
  readonly totals: Totals = { ok: 0, failed: 0, notAllowed: 0, notPossible: 0 };
  /** Set by Ctrl+C or SIGTERM: no new step starts; the cleanup still runs. */
  stopping = false;
  /** Asked before each step too (the command keeps its own switch). */
  halted?: () => boolean;
  private current?: Step;
  /** The request the client made last. */
  last?: CallInfo;

  constructor(private readonly write: (line: string) => void) {}

  /** The client tells the output of every request and its answer. */
  note(info: CallInfo): void {
    this.last = info;
    this.current?.saw(info);
  }

  /** Throws Interrupted once Ctrl+C or SIGTERM is pending. */
  check(): void {
    if (this.stopping || this.halted?.()) throw new Interrupted();
  }

  /** A fixed sentence of the summary or a refusal, on one line. */
  fixed(sentence: string): void {
    if (/[\r\n]/.test(sentence)) throw new Error('a sentence is one line');
    this.lines.push(sentence);
    this.write(sentence);
  }

  /**
   * Names one item of a step over many items, to print under the step line
   * when the step failed: which record holds the media file, and what the
   * request answered. The eight first are printed, the rest are counted.
   */
  item(
    noun: Noun,
    id: number,
    role: string,
    detail?: 'type' | 'size',
    served?: number | string,
    record?: number | string
  ): void {
    const step = this.current;
    if (!step) throw new Error('an item belongs to a step');
    step.named += 1;
    if (step.named > ITEMS_NAMED) return;
    const what = [
      `${noun} ${number(id)}`,
      MEDIA_ROLES.has(role) ? `(${role})` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const answer = [
      this.last ? callOf(this.last) : '',
      detail === 'type' &&
      typeof served === 'string' &&
      typeof record === 'string'
        ? `serves ${knownType(served)}, the record says ${knownType(record)}`
        : '',
      detail === 'size' &&
      typeof served === 'number' &&
      typeof record === 'number'
        ? `serves ${served} bytes, the record says ${record}`
        : '',
    ].filter(Boolean);
    step.items.push(`    ${what}: ${answer.join('; ')}`);
  }

  private async run<T>(
    id: string,
    say: string,
    body: (step: Step) => Promise<T>
  ): Promise<StepResult<T>> {
    this.check();
    if (id !== 'cleanup' && !ROW_IDS.has(id))
      throw new Error(
        'unknown interaction id: a step is one of the handoff rows'
      );
    // A capital letter is the shape of a name: the text of a step has none.
    if (!/^[a-z][a-z0-9 ,'():%-]*$/.test(say))
      throw new Error(
        'the text of a step is fixed English in lower case, never a value'
      );
    const step = new Step(this, id);
    const outer = this.current;
    this.current = step;
    let value: T | undefined;
    try {
      value = await body(step);
    } catch (error) {
      this.current = outer;
      if (error instanceof Interrupted) throw error;
      step.end.crashed(
        error instanceof NoAnswer
          ? 'no answer'
          : error instanceof RouteRefused
            ? 'refused by the route allowlist'
            : 'internal error'
      );
      // The class of the error is a fixed name; its message may hold anything.
      if (!(error instanceof NoAnswer || error instanceof RouteRefused))
        step.crashedWith = errorName(error);
    }
    this.current = outer;
    const result: StepResult<T> = {
      id,
      say,
      outcome: step.outcome,
      line: step.line(say),
      value,
    };
    this.results.push(result);
    this.totals[COUNTED[step.outcome]] += 1;
    this.lines.push(result.line);
    this.write(result.line);
    // the items a failed step named come under its line
    for (const item of step.items) {
      this.lines.push(item);
      this.write(item);
    }
    if (step.named > ITEMS_NAMED) {
      const more = `    and ${step.named - ITEMS_NAMED} more`;
      this.lines.push(more);
      this.write(more);
    }
    return result;
  }

  /** One step of the person, named by an interaction of the handoff. */
  step<T>(id: string, say: string, body: (step: Step) => Promise<T>) {
    return this.run(id, say, body);
  }

  /** One step of the cleanup: no interaction of the handoff. */
  task<T>(say: string, body: (step: Step) => Promise<T>) {
    return this.run('cleanup', say, body);
  }
}
