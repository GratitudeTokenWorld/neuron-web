// Run by append-log.test.ts and killed at a random moment: appends to one file, printing each body once it is on disk.
import { AppendLog } from './append-log.js';

const log = new AppendLog(process.argv[2]!);
await log.read(() => {});
for (let i = 0; ; i++) {
  const body = `${process.pid}-${i}-${'x'.repeat((i * 977) % 9000)}`;
  await log.append(new Uint8Array(Buffer.from(body)));
  process.stdout.write(`${body}\n`);
}
