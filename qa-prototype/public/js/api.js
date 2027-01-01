/**
 * Every request to the API goes through here: with credentials, with buttons
 * disabled while it runs, and with each failure remembered for the checklist
 * (the last ten, as method, path and status: never a query or a body).
 */
import { API } from '../config.js';

export class ApiError extends Error {
  constructor(status, message, body = null) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

const errors = [];
const hex = (buffer) =>
  Array.from(new Uint8Array(buffer), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');

/** The status and the "error" text of the API, then what it says about its fields. */
function errorText(json, response) {
  const fields = (json?.details?.fields ?? [])
    .map((field) => [field.path, field.message].filter(Boolean).join(': '))
    .slice(0, 3);
  return [json?.error || response.statusText || 'Error', ...fields].join(' — ');
}

function remember(method, path, status) {
  errors.push({ method, path: new URL(path, location.href).pathname, status });
  if (errors.length > 10) errors.shift();
}

export const recentErrors = () => errors.map((error) => ({ ...error }));

/** A file of the API on the address of the API, whatever origin the API wrote. */
export const mediaUrl = (url) => API + new URL(url, location.href).pathname;

// ---- buttons stay disabled while a request runs ---------------------------

let running = 0;
const locked = new Set();
let focused;

function lock() {
  if (running++ > 0) return;
  focused = document.activeElement;
  for (const control of document.querySelectorAll('button:not([disabled])')) {
    control.disabled = true;
    locked.add(control);
  }
}

function unlock() {
  if (running > 0 && --running > 0) return;
  for (const control of locked) control.disabled = false;
  locked.clear();
  // A disabled button loses the focus: give it back when it is still there.
  if (document.activeElement === document.body && focused?.isConnected)
    focused.focus();
}

// ---- the calls -------------------------------------------------------------

async function send(method, path, headers, body, expected = []) {
  lock();
  try {
    const response = await fetch(API + path, {
      method,
      credentials: 'include',
      headers,
      body,
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // Not JSON (a proxy may answer HTML): the status says enough.
    }
    if (!response.ok) {
      if (!expected.includes(response.status))
        remember(method, path, response.status);
      throw new ApiError(response.status, errorText(json, response), json);
    }
    return json;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    remember(method, path, 0);
    throw new ApiError(0, 'The API gave no answer.');
  } finally {
    unlock();
  }
}

/** A JSON call; `body` is sent as JSON, and only with one. `expected` are statuses that are an answer, not an error (401 when asking who is signed in). */
export const api = (method, path, body, expected) =>
  send(
    method,
    path,
    body === undefined ? {} : { 'Content-Type': 'application/json' },
    body === undefined ? undefined : JSON.stringify(body),
    expected
  );

/** One file as the whole body of POST /v2/media, with the digest it checks. */
export async function upload(file) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    await file.arrayBuffer()
  );
  return send(
    'POST',
    `/v2/media?filename=${encodeURIComponent(file.name)}`,
    { 'Content-Type': file.type, 'x-content-sha256': hex(digest) },
    file
  );
}
