/**
 * How the storage node program ends: on SIGTERM or SIGINT it stops cleanly inside systemd's limit, and an error
 * nothing handled ends it with a failure, so systemd restarts it whole instead of leaving it running half-broken.
 */

/** systemd waits TimeoutStopSec (30 s in scripts/neuron-storage.service) before SIGKILL: stop gives up well before. */
export const STOP_WITHIN_MS = 20_000;

export interface Ending {
  /** Ends once what is pending has drained. */
  exit(code: number): void;
  /** Ends now. */
  abort(code: number): void;
  log(m: string): void;
}

/**
 * Runs `stop` on the first signal and exits 0 when it finished, 1 when it failed or took past `withinMs`.
 * `own`: the program's own reason to end, logged, with the code it exits with after the same clean stop.
 */
export function exitOnSignals(stop: () => Promise<void>, end: Ending, withinMs = STOP_WITHIN_MS, own?: { reason: Promise<string>; code: number }): () => void {
  let stopping = false;
  const onSignal = (signal: string, code = 0) => {
    if (stopping) return;
    stopping = true;
    end.log(`${signal}: stopping`);
    const timer = setTimeout(() => { end.log(`not stopped within ${withinMs / 1000} s: exiting`); end.abort(code || 1); }, withinMs);
    stop().then(
      () => { clearTimeout(timer); end.log('stopped'); end.exit(code); },
      (e: unknown) => { clearTimeout(timer); end.log(`stop failed: ${message(e)}`); end.exit(code || 1); },
    );
  };
  const term = () => onSignal('SIGTERM'), int = () => onSignal('SIGINT');
  process.on('SIGTERM', term);
  process.on('SIGINT', int);
  void own?.reason.then(why => onSignal(why, own.code));
  return () => { process.off('SIGTERM', term); process.off('SIGINT', int); };
}

/** Any error that reaches the top ends the process with 1. */
export function exitOnUnhandled(end: Ending): () => void {
  const fail = (what: string) => (e: unknown) => { end.log(`${what}: ${message(e)}: exiting`); end.abort(1); };
  const ex = fail('unhandled error'), rej = fail('unhandled rejection');
  process.on('uncaughtException', ex);
  process.on('unhandledRejection', rej);
  return () => { process.off('uncaughtException', ex); process.off('unhandledRejection', rej); };
}

/** The message and where it was thrown; never the error's own fields, which may carry what it was handling. */
export function message(e: unknown): string {
  if (!(e instanceof Error)) return 'a non-error value was thrown';
  const at = e.stack?.split('\n').find(l => l.trim().startsWith('at '))?.trim();
  return `${e.message.slice(0, 500)}${at ? ` (${at})` : ''}`;
}
