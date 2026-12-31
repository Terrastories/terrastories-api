/**
 * Reads a V1 (Rails) form the way a browser submits it (#433), so that the
 * writes check sends what the real page sends: hidden fields, unchanged values,
 * empty file inputs and the form's own token.
 */
import { randomUUID } from 'node:crypto';
import { LayoutError, tagsOf } from './v1-pages.js';

export interface FormFile {
  name: string;
  type: string;
  bytes: Uint8Array;
}

const unescape = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');

interface Control {
  name: string;
  /** Values the control sends as the page stands. */
  values: string[];
  /** Values the page offers; undefined where any text can be typed. */
  offered?: string[];
  file?: true;
}

export class V1Form {
  private readonly files = new Map<string, FormFile>();

  private constructor(
    readonly action: string,
    private readonly controls: Control[]
  ) {}

  /** The one form on the page that has a control with this name. */
  static read(html: string, holds: string): V1Form {
    const tags = tagsOf(html);
    const found: V1Form[] = [];
    for (let i = 0; i < tags.length; i++) {
      const form = tags[i]!;
      if (form.close || form.name !== 'form') continue;
      const end = tags.findIndex(
        (t, at) => at > i && t.close && t.name === 'form'
      );
      if (end < 0) throw new LayoutError('a form is not closed');
      const controls: Control[] = [];
      for (let at = i + 1; at < end; at++) {
        const { name: tag, close, attrs, end: from } = tags[at]!;
        const name = attrs.name;
        if (close || !name || 'disabled' in attrs) continue;
        const closing = () => {
          const stop = tags.findIndex(
            (t, n) => n > at && t.close && t.name === tag
          );
          if (stop < 0 || stop > end)
            throw new LayoutError('a field is not closed');
          return stop;
        };
        if (tag === 'textarea') {
          const text = html.slice(from, tags[closing()]!.start);
          controls.push({
            name,
            values: [unescape(text.replace(/^\r?\n/, ''))],
          });
        } else if (tag === 'select') {
          const options = tags
            .slice(at, closing())
            .filter((t) => !t.close && t.name === 'option');
          const value = (t: (typeof options)[number]) => t.attrs.value ?? '';
          const chosen =
            options.find((t) => 'selected' in t.attrs) ?? options[0];
          controls.push({
            name,
            values: chosen ? [value(chosen)] : [],
            offered: options.map(value),
          });
        } else if (tag === 'input') {
          const type = (attrs.type ?? 'text').toLowerCase();
          if (['submit', 'button', 'image', 'reset'].includes(type)) continue;
          if (type === 'file') controls.push({ name, values: [], file: true });
          else if (type === 'checkbox' || type === 'radio')
            controls.push({
              name,
              values: 'checked' in attrs ? [attrs.value ?? 'on'] : [],
              offered: [attrs.value ?? 'on'],
            });
          else controls.push({ name, values: [attrs.value ?? ''] });
        }
      }
      if (controls.some((c) => c.name === holds))
        found.push(
          new V1Form(
            new URL(form.attrs.action ?? '', 'http://v1.invalid').pathname,
            controls
          )
        );
    }
    if (found.length !== 1)
      throw new LayoutError('the page has not one such form');
    return found[0]!;
  }

  private named(name: string): Control[] {
    const controls = this.controls.filter((c) => c.name === name);
    if (controls.length === 0)
      throw new LayoutError('the form has no such field');
    return controls;
  }

  /** Types a text, or picks an option that the page offers. */
  fill(name: string, value: string): this {
    const [control, more] = this.named(name);
    if (more || control!.file) throw new LayoutError('not a single field');
    if (control!.offered && !control!.offered.includes(value))
      throw new LayoutError('the page does not offer this option');
    control!.values = [value];
    return this;
  }

  /** Ticks exactly these boxes of a list. */
  tick(name: string, values: string[]): this {
    const boxes = this.named(name).filter((c) => c.offered);
    if (!values.every((v) => boxes.some((c) => c.offered!.includes(v))))
      throw new LayoutError('the page does not offer this box');
    for (const box of boxes)
      box.values = box.offered!.filter((v) => values.includes(v));
    return this;
  }

  attach(name: string, file: FormFile): this {
    if (!this.named(name).some((c) => c.file))
      throw new LayoutError('not a file field');
    this.files.set(name, file);
    return this;
  }

  /** The fields without files, as they would be sent now. */
  fields(): [name: string, value: string][] {
    return this.controls.flatMap(({ name, values }) =>
      values.map((value): [string, string] => [name, value])
    );
  }

  /**
   * The multipart body. Written out here because Node's FormData leaves out
   * `filename=""` for a file input that nobody used. V1 then reads an empty
   * text, which deletes the file that is there; a browser never sends that.
   */
  body(extra: [name: string, value: string][] = []): {
    headers: { 'content-type': string };
    rawBody: Uint8Array;
  } {
    const boundary = 'writes-check-' + randomUUID();
    const quote = (text: string) =>
      text.replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');
    const parts: Uint8Array[] = [];
    const add = (name: string, file: FormFile | undefined, value: string) => {
      const head = file
        ? `; filename="${quote(file.name)}"\r\nContent-Type: ${file.type}`
        : '';
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${quote(name)}"${head}\r\n\r\n`
        ),
        file ? file.bytes : Buffer.from(value.replace(/\r\n|\r|\n/g, '\r\n')),
        Buffer.from('\r\n')
      );
    };
    const unused: FormFile = {
      name: '',
      type: 'application/octet-stream',
      bytes: new Uint8Array(),
    };
    for (const { name, values, file } of this.controls) {
      for (const value of values) add(name, undefined, value);
      if (file) add(name, this.files.get(name) ?? unused, '');
    }
    for (const [name, value] of extra) add(name, undefined, value);
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return {
      headers: { 'content-type': 'multipart/form-data; boundary=' + boundary },
      rawBody: new Uint8Array(Buffer.concat(parts)),
    };
  }
}

/** The page's token for links that write, such as "Delete". */
export function pageToken(html: string): string {
  const token = tagsOf(html).find(
    (t) => !t.close && t.name === 'meta' && t.attrs.name === 'csrf-token'
  )?.attrs.content;
  if (!token) throw new LayoutError('the page has no token');
  return token;
}
