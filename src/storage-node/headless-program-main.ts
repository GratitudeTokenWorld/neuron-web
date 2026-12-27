/**
 * The storage node program, run with tsx as the relay is (`npm run storage-node -- <command>`; scripts/neuron-storage.service):
 *
 *   init   [--config <file>]                       directories, key, and the join request for the owner
 *   join   [--config <file>] [--answer-file <f>]   the owner's answer, from the file or from stdin
 *   run    [--config <file>]                       serve until SIGTERM or SIGINT
 *   status [--config <file>] [--json]              the running node's figures
 *
 * Exit codes: 0 done, 1 failed (systemd restarts), 3 status found nothing running, 78 a setting to fix (no restart).
 */
import { Console } from 'node:console';
import { readFileSync } from 'node:fs';
import { ConfigError, EXIT_CONFIG, devSwitchError, nodeVersionError, parseArgs, readConfig } from './program-config';
import { exitOnUnhandled, message } from './program-process';
import { formatStatus, readStatus, statusEndpoint } from './program-status';

const log = (m: string) => { process.stderr.write(`[storage-node] ${m}\n`); };
/** The native WebRTC library's release, once it is loaded. */
let releaseRtc = () => {};
let ending = false;
/**
 * Ends by releasing the WebRTC library and letting the event loop drain, forced only if it has not after a few
 * seconds. MEASURED on Windows: process.exit right after the node stops aborts in libuv (exit code 3221226505, not the
 * one asked for, which would defeat RestartPreventExitStatus); released and drained, a run ended in 91 ms.
 */
const exit = (code: number) => {
  ending = true;
  try { releaseRtc(); } catch { /* ending anyway */ }
  process.exitCode = code;
  setTimeout(() => process.exit(code), 5_000).unref();
};
/** For an error nothing handled, and a stop that hung: at once, unless already ending (a released channel's late send). */
const abort = (code: number) => { if (!ending) process.exit(code); };

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) log('paste the answer, then press Ctrl-D');
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  process.umask(0o077);
  exitOnUnhandled({ log, exit, abort });
  const args = parseArgs(process.argv.slice(2));
  const unfit = nodeVersionError(process.versions.node) ?? devSwitchError(process.env);
  if (unfit) throw new ConfigError(unfit);
  const cfg = readConfig(args.config);
  if (args.command === 'status') {
    const f = await readStatus(statusEndpoint(cfg.dataDir));
    process.stdout.write(args.json ? `${JSON.stringify(f ?? { running: false })}\n` : formatStatus(f));
    return exit(f ? 0 : 3);
  }
  // The app's own lines go to the log too: stdout carries only what the operator asked for (init's request).
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
  // Before anything loads smoke, which reads the WebRTC globals as it loads (rtc-adapter.ts).
  const { RTCPeerConnection } = await import('node-datachannel/polyfill');
  const { cleanup } = await import('node-datachannel');
  releaseRtc = cleanup;
  const { installRtcGlobals } = await import('./rtc-adapter');
  installRtcGlobals(RTCPeerConnection as unknown as Parameters<typeof installRtcGlobals>[0],
    cfg.udpPorts ? { portRangeBegin: cfg.udpPorts[0], portRangeEnd: cfg.udpPorts[1] } : {});
  const program = await import('./headless-program');
  const io = {
    log, exit, abort,
    out: (s: string) => { process.stdout.write(s); },
    readAnswer: async () => args.answerFile ? readFileSync(args.answerFile, 'utf8') : readStdin(),
  };
  if (args.command === 'run') return program.runUntilSignal(cfg, io);
  await (args.command === 'init' ? program.initCommand(cfg, io) : program.joinCommand(cfg, io));
  exit(0);
}

main().catch((e: unknown) => {
  if (e instanceof ConfigError) { log(e.message); exit(EXIT_CONFIG); return; }
  log(message(e));
  exit(1);
});
