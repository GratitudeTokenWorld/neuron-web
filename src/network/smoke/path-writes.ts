/**
 * One write per path at a time. smoke's `FileSystem.write` deletes the file,
 * adds its record and then its blobs in separate IndexedDB transactions, so two
 * writes of one path interleave: the second fails "Key already exists in the
 * object store" (MEASURED in T9, 2026-12-20: a provider's pull and the owner's
 * push landed the same block together), or both writers' blobs end up under
 * one record. A pushed block and a pulled one are the same bytes (both are
 * hash-checked), so writing them one after the other is all that is needed.
 */

export interface WritableFs {
  write(path: string, data: Uint8Array): Promise<void>;
}

export class PathWrites {
  /** Path → the tail of its write chain; removed when it drains. */
  readonly #tails = new Map<string, Promise<void>>();

  constructor(private readonly fs: WritableFs) {}

  write(path: string, data: Uint8Array): Promise<void> {
    const prev = this.#tails.get(path) ?? Promise.resolve();
    const run = prev.catch(() => { /* the earlier writer's failure is its own */ })
      .then(() => this.fs.write(path, data));
    this.#tails.set(path, run);
    run.then(() => {}, () => {}).then(() => { if (this.#tails.get(path) === run) this.#tails.delete(path); });
    return run;
  }

  /** Paths with a write in flight. */
  get pending(): number { return this.#tails.size; }
}
