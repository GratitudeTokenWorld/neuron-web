/**
 * Where a device keeps its filler (engine/content/filler.ts): apart from the blocks, so that it is never counted, offered, or given to anybody as one.
 */

/** Names are given by filler-keeper.ts. The browser's: filler-opfs.ts; a server's: storage-node/program-filler.ts. */
export interface FillerFiles {
  /** What is here whole. Undefined: there is no place for filler on this device. */
  list(): Promise<string[] | undefined>;
  /** Null: not here. */
  read(name: string, start: number, end: number): Promise<Uint8Array | null>;
  /** Whole or not at all. Throws when the disk is full. */
  write(name: string, block: Uint8Array): Promise<void>;
  drop(name: string): Promise<void>;
  /** Is the disk so full that filler must give way? A browser does not say. */
  tight?(): boolean;
}
