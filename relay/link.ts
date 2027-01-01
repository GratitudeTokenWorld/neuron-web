/**
 * Notes between two devices of one person while one is added to the other's account (src/app/device-link.ts). A note is sealed under a secret that went from screen
 * to camera, so a relay can neither read nor change it; its id says nothing about either. In memory only, for ten minutes. The first under an id stands: a second would be
 * somebody else who saw the code, and the one who comes late is told.
 */
import type { IncomingMessage, ServerResponse } from 'http';
import { readJsonBody } from './http-util.js';
import { ipBucket, checkAndRecordIp, getClientIp, ipLinkGetLog, ipLinkPostLog, LINK_GET_IP_MAX, LINK_POST_IP_MAX, PRESENCE_IP_WINDOW_MS } from './rate-limit.js';

export const NOTE_MS = 10 * 60_000;
/** A request or an answer, sealed, in base64 (an answer is 360 characters before that). */
export const MAX_NOTE = 1_000;
/** 5 MB at most. Full: refused, and the person is told to try again; other relays take it. */
export const MAX_NOTES = 5_000;
/** Of one address at once: adding a device takes three. So a few dozen addresses cannot fill it. */
export const MAX_NOTES_IP = 12;

/** id → note, oldest first: all live equally long. */
const notes = new Map<string, { box: string; from: string; until: number }>();
/** address → its notes here; a count of none is removed with the last of them. */
const held = new Map<string, number>();
const sweep = (now: number): void => {
  for (const [id, n] of notes) {
    if (n.until > now) break;
    notes.delete(id);
    const left = held.get(n.from)! - 1;
    if (left > 0) held.set(n.from, left); else held.delete(n.from);
  }
};

/** Undefined when it is kept, else the HTTP status that says why not. */
export function putNote(id: unknown, box: unknown, from: string, now = Date.now()): 400 | 409 | 503 | undefined {
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) || typeof box !== 'string' || box.length > MAX_NOTE || !/^[A-Za-z0-9+/]+=*$/.test(box)) return 400;
  sweep(now);
  const have = notes.get(id);
  if (have) return have.box === box ? undefined : 409;
  const mine = held.get(from) ?? 0;
  if (notes.size >= MAX_NOTES || mine >= MAX_NOTES_IP) return 503;
  notes.set(id, { box, from, until: now + NOTE_MS });
  held.set(from, mine + 1);
  return undefined;
}
export function getNote(id: string, now = Date.now()): string | undefined { sweep(now); return notes.get(id)?.box; }
export const clearNotes = (): void => { notes.clear(); held.clear(); };

const ERRORS = { 400: 'not a note', 409: 'taken by somebody else', 503: 'full: try again in some minutes' } as const;
const answer = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

/** POST /link {id, box} */
export async function handleLinkPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!checkAndRecordIp(ipLinkPostLog, getClientIp(req), LINK_POST_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) { answer(res, 429, { error: 'too many notes' }); return; }
  let body: { id?: unknown; box?: unknown };
  try { body = await readJsonBody(req) as typeof body; } catch { answer(res, 400, { error: ERRORS[400] }); return; }
  const wrong = putNote(body.id, body.box, ipBucket(getClientIp(req)));
  answer(res, wrong ?? 200, wrong ? { error: ERRORS[wrong] } : { ok: true });
}

/** GET /link?id= → {box}, or {} while there is none: asked every two seconds, so not a 404 that fills the browser's console. */
export function handleLinkGet(req: IncomingMessage, res: ServerResponse): void {
  if (!checkAndRecordIp(ipLinkGetLog, getClientIp(req), LINK_GET_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) { answer(res, 429, { error: 'too many questions' }); return; }
  const box = getNote(new URL(req.url ?? '', 'http://x').searchParams.get('id') ?? '');
  answer(res, 200, box ? { box } : {});
}
