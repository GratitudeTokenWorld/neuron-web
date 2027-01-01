import type { FillerFiles } from './filler-files';

/** The browser's: a directory beside that of the large blocks. */
export class OpfsFiller implements FillerFiles {
  private dir?: Promise<FileSystemDirectoryHandle | undefined>;
  private open(): Promise<FileSystemDirectoryHandle | undefined> {
    return this.dir ??= (async () => {
      try { return await (await navigator.storage.getDirectory()).getDirectoryHandle('neuronchain-filler', { create: true }); } catch { return undefined; }
    })();
  }

  async list(): Promise<string[] | undefined> {
    const dir = await this.open(), out: string[] = [];
    if (!dir) return undefined;
    // What a write was cut off from has another ending (Chromium: .crswap).
    for await (const [name] of dir as unknown as AsyncIterable<[string, FileSystemHandle]>) if (name.includes('.')) await dir.removeEntry(name).catch(() => {}); else out.push(name);
    return out;
  }
  async read(name: string, start: number, end: number): Promise<Uint8Array | null> {
    try {
      const file = await (await (await this.open())!.getFileHandle(name)).getFile();
      return new Uint8Array(await file.slice(start, end).arrayBuffer());
    } catch { return null; }
  }
  async write(name: string, block: Uint8Array): Promise<void> {
    const dir = (await this.open())!, to = await (await dir.getFileHandle(name, { create: true })).createWritable();
    try { await to.write(block as Uint8Array<ArrayBuffer>); await to.close(); } catch (e) {
      await to.abort().catch(() => {});
      await dir.removeEntry(name).catch(() => {});   // or an empty file stays under the name
      throw e;
    }
  }
  async drop(name: string): Promise<void> { await (await this.open())?.removeEntry(name).catch(() => {}); }
}
