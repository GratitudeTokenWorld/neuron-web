import { TEST_DATA_DIR } from './test-data-dir.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { closeSync, existsSync, ftruncateSync, openSync, promises as fs, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { crc32 } from 'zlib';
import { AppendLog, FRAME_BYTES, HEAD_BYTES, MAX_BODY } from './append-log.js';

let n = 0, file = '';
beforeEach(() => { file = join(TEST_DATA_DIR, `log-${n++}.bin`); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const bytes = (s: string) => new Uint8Array(Buffer.from(s));
/** Every body in the file, as a relay that starts now reads them. */
async function bodies(f = file): Promise<string[]> {
  const out: string[] = [];
  await new AppendLog(f).read(b => out.push(Buffer.from(b).toString('latin1')));
  return out;
}
async function written(...texts: string[]): Promise<Buffer> {
  const log = new AppendLog(file);
  for (const t of texts) await log.append(bytes(t));
  return readFileSync(file);
}
/** Where each frame of `f` begins. */
function starts(f: Buffer): number[] {
  const out: number[] = [];
  for (let at = HEAD_BYTES; at < f.length; at += FRAME_BYTES + f.readUInt32BE(at)) out.push(at);
  return out;
}

describe('AppendLog', () => {
  it('no file is empty and makes none; what was appended comes back in order, and nothing earlier is rewritten', async () => {
    expect(await bodies()).toEqual([]);
    expect(existsSync(file)).toBe(false);
    const log = new AppendLog(file), texts = Array.from({ length: 200 }, (_, i) => `body ${i}`);
    for (const t of texts) await log.append(bytes(t));
    const before = readFileSync(file);
    await log.append(bytes('one more'));
    const after = readFileSync(file);
    expect(after.length).toBe(before.length + FRAME_BYTES + 8);
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
    expect(await bodies()).toEqual([...texts, 'one more']);
    for (const wrong of [new Uint8Array(0), new Uint8Array(MAX_BODY + 1)]) await expect(log.append(wrong)).rejects.toThrow();
    await log.append(new Uint8Array(MAX_BODY));
    expect((await bodies()).at(-1)).toHaveLength(MAX_BODY);
  });

  it('cut at every byte of the last append: that one is put aside, the rest is there, and the next append follows', async () => {
    const whole = await written('first', 'second', 'the last one'), last = starts(whole)[2]!;
    for (let cut = last; cut < whole.length; cut++) {
      writeFileSync(file, whole.subarray(0, cut));
      const log = new AppendLog(file), got: string[] = [];
      await log.read(b => got.push(Buffer.from(b).toString()));
      expect(got, `cut at ${cut}`).toEqual(['first', 'second']);
      if (cut > last) expect(readFileSync(`${file}.dropped`).equals(whole.subarray(last, cut))).toBe(true);
      await log.append(bytes('next'));
      expect(await bodies()).toEqual(['first', 'second', 'next']);
    }
  });

  it('any one byte wrong before the last append, the head included, stops the read and changes nothing', async () => {
    const whole = await written('first', 'second', 'third'), last = starts(whole)[2]!;
    for (let at = 0; at < last; at++) {
      const bad = Buffer.from(whole);
      bad[at]! ^= 0x41;
      writeFileSync(file, bad);
      await expect(new AppendLog(file).read(() => {}), `byte ${at}`).rejects.toThrow(/unreadable/);
      await expect(new AppendLog(file).append(bytes('x')), `byte ${at}`).rejects.toThrow(/unreadable/);
      expect(readFileSync(file).equals(bad)).toBe(true);
    }
    for (const foreign of ['', '[]', 'x'.repeat(500)]) {
      writeFileSync(file, foreign);
      await expect(new AppendLog(file).append(bytes('x'))).rejects.toThrow(/unreadable/);
      expect(readFileSync(file, 'utf8')).toBe(foreign);
    }
  });

  it('a page lost from the last append is that append unfinished; lost from an earlier one, or with more after it, it is damage', async () => {
    const big = 'b'.repeat(20_000), hole = (f: Buffer, frame: number) => { const c = Buffer.from(f); c.fill(0, starts(f)[frame]! + 8192, starts(f)[frame]! + 12_288); return c; };
    const whole = await written(big, 'small', big);
    writeFileSync(file, hole(whole, 2));
    expect(await bodies()).toEqual([big, 'small']);
    writeFileSync(file, hole(whole, 0));
    await expect(bodies()).rejects.toThrow(/damaged/);
    // A damaged frame, and after it one that is itself unfinished: the first was acknowledged.
    const two = Buffer.from(whole.subarray(0, whole.length - 20_000 + 5));
    two[starts(whole)[1]! + FRAME_BYTES]! ^= 1;
    writeFileSync(file, two);
    await expect(bodies()).rejects.toThrow(/damaged/);
    // More than one append can leave.
    writeFileSync(file, Buffer.concat([whole, Buffer.alloc(MAX_BODY + FRAME_BYTES + 1, 7)]));
    await expect(bodies()).rejects.toThrow(/damaged/);
  });

  it('attack: bytes that look like a frame, inside an append cut short, do not stop a relay from starting', async () => {
    // All a stranger can know but the salt: where its block will lie, and the rules.
    const prefix = await written('first'), at = prefix.length + FRAME_BYTES, body = bytes('evil');
    const place = Buffer.alloc(12); place.writeBigUInt64BE(BigInt(at)); place.writeUInt32BE(body.length, 8);
    const check = Buffer.alloc(4); check.writeUInt32BE(crc32(place));
    const forged = Buffer.concat([place.subarray(8), check, createHash('sha256').update(place).update(body).digest().subarray(0, 16), body]);
    await fs.appendFile(file, Buffer.concat([Buffer.alloc(FRAME_BYTES, 9), forged]));
    expect(await bodies()).toEqual(['first']);
  });

  it('a frame moved to another place, or taken from another file, is none', async () => {
    const whole = await written('aaaa', 'bbbb', 'cccc'), [a, b, c] = starts(whole) as [number, number, number];
    writeFileSync(file, Buffer.concat([whole.subarray(0, a), whole.subarray(b, c), whole.subarray(a, b), whole.subarray(c)]));   // swapped
    await expect(bodies()).rejects.toThrow(/damaged/);
    const other = `${file}.other`;
    await new AppendLog(other).append(bytes('aaaa'));
    writeFileSync(file, Buffer.concat([whole.subarray(0, HEAD_BYTES), readFileSync(other).subarray(HEAD_BYTES)]));
    expect(await bodies()).toEqual([]);   // alone at the end: unfinished, and never the other file's
  });

  it('an append that fails half way rejects, and the same body again is there once', async () => {
    const log = new AppendLog(file);
    await log.append(bytes('first'));
    const probe = await fs.open(file, 'r'), proto = Object.getPrototypeOf(probe) as typeof probe;
    await probe.close();
    const real = proto.write;
    const write = vi.spyOn(proto, 'write').mockImplementationOnce(async function (this: unknown, buf: unknown, from: unknown, _len: unknown, at: unknown) {
      await (real as never as (...a: unknown[]) => Promise<unknown>).call(this, buf, from, 30, at);
      throw new Error('disk full');
    } as never);
    const second = 'second, longer than what follows it here';
    await expect(log.append(bytes(second))).rejects.toThrow('disk full');
    expect(readFileSync(file).length).toBeGreaterThan(HEAD_BYTES + FRAME_BYTES + 5);   // something was left
    await log.append(bytes('x'));
    expect(readFileSync(file).length).toBe(HEAD_BYTES + 2 * FRAME_BYTES + 5 + 1);      // and none of it is behind what came instead
    await log.append(bytes(second));
    write.mockRestore();
    expect(await bodies()).toEqual(['first', 'x', second]);
  });

  it('a file somebody cut while the relay runs is not written past its end', async () => {
    const log = new AppendLog(file);
    await log.append(bytes('first')); await log.append(bytes('second'));
    const fd = openSync(file, 'r+'); ftruncateSync(fd, HEAD_BYTES + 3); closeSync(fd);
    await expect(log.append(bytes('third'))).rejects.toThrow(/shorter/);
  });

  it('remove sets the file aside whole, and what follows is a new file with a salt of its own', async () => {
    const log = new AppendLog(file);
    await log.remove();                                   // none yet
    await log.append(bytes('old'));
    const old = readFileSync(file);
    await log.remove();
    expect(readFileSync(`${file}.bak`).equals(old)).toBe(true);
    expect(existsSync(file)).toBe(false);
    await log.append(bytes('new'));
    expect(await bodies()).toEqual(['new']);
    expect(readFileSync(file).subarray(8, 24).equals(old.subarray(8, 24))).toBe(false);
    expect(readFileSync(`${file}.bak`).equals(old)).toBe(true);
  });

  it('killed while it writes, nothing it acknowledged is missing', async () => {
    const child = fileURLToPath(new URL('./append-kill-child.ts', import.meta.url));
    for (let round = 0; round < 3; round++) {
      const p = spawn(process.execPath, ['--import', 'tsx', child, file], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      await new Promise<void>((ok, fail) => {
        const after = 30 + Math.floor(Math.random() * 100);
        p.once('error', fail);
        p.once('exit', () => ok());
        p.stdout.on('data', d => { out += d; if (out.split('\n').length > after) p.kill('SIGKILL'); });
      });
      const said = out.slice(0, out.lastIndexOf('\n')).split('\n'), there = new Set(await bodies());
      expect(said.length).toBeGreaterThan(10);
      expect(said.filter(s => !there.has(s))).toEqual([]);
    }
  }, 60_000);
});
