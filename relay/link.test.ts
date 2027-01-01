import { beforeEach, describe, expect, it } from 'vitest';
import { clearNotes, getNote, MAX_NOTE, MAX_NOTES, MAX_NOTES_IP, NOTE_MS, putNote as putFrom } from './link.js';

let from = 0;
/** Each from an address of its own. */
const putNote = (i: unknown, box: unknown, now: number) => putFrom(i, box, `ip${from++}`, now);

const id = (n: number): string => n.toString(16).padStart(64, '0');
describe('notes between two devices', () => {
  beforeEach(clearNotes);

  it('the first under an id stands, and the same one again is no error', () => {
    expect([putNote(id(1), 'QUJD', 0), putNote(id(1), 'QUJD', 1), putNote(id(1), 'WFla', 2), getNote(id(1), 3), getNote(id(2), 3)]).toEqual([undefined, undefined, 409, 'QUJD', undefined]);
  });

  it('is gone after ten minutes, and its id free', () => {
    putNote(id(1), 'QUJD', 0);
    expect([getNote(id(1), NOTE_MS - 1), getNote(id(1), NOTE_MS), putNote(id(1), 'WFla', NOTE_MS)]).toEqual(['QUJD', undefined, undefined]);
  });

  it('takes nothing that is not a note, and no more than it has room for', () => {
    for (const [i, b] of [['x', 'QUJD'], [id(1).toUpperCase().replace('0', 'A'), 'QUJD'], [id(1), ''], [id(1), '<b>'], [id(1), 'A'.repeat(MAX_NOTE + 1)], [1, 'QUJD'], [id(1), null]]) expect(putNote(i, b, 0)).toBe(400);
    for (let n = 0; n < MAX_NOTES; n++) putNote(id(n), 'QUJD', n < 10 ? 0 : 1_000);
    expect(putNote(id(MAX_NOTES), 'QUJD', 1_001)).toBe(503);
    expect(putNote(id(MAX_NOTES), 'QUJD', NOTE_MS)).toBeUndefined();      // ten have gone
  });

  it('one address has room for a few devices, not for everybody\'s; what has gone counts no more', () => {
    for (let n = 0; n < MAX_NOTES_IP; n++) expect(putFrom(id(n), 'QUJD', 'a', n)).toBeUndefined();
    expect([putFrom(id(99), 'QUJD', 'a', 50), putFrom(id(0), 'QUJD', 'a', 50), putFrom(id(99), 'QUJD', 'b', 50)]).toEqual([503, undefined, undefined]);
    expect([putFrom(id(100), 'QUJD', 'a', NOTE_MS), putFrom(id(101), 'QUJD', 'a', NOTE_MS)]).toEqual([undefined, 503]);   // the first of them has gone
  });
});
