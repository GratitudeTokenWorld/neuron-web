/**
 * Relay configuration: every environment variable the relay reads, and the
 * constants more than one relay module shares. Read once, at import — a relay
 * restart is the only way to change any of it (as before the split).
 */

export const PORT = parseInt(process.env.PORT || '9090', 10);
// The one address it listens on: 127.0.0.1 for a network on this machine alone (scripts/devnet.mts). Unset: all of them.
export const LISTEN = process.env.RELAY_LISTEN || '';
// All runtime state (identity keys, face DB, archives, logs) lives under one
// gitignored directory; each *_FILE env var overrides one path.
export const DATA_DIR = process.env.RELAY_DATA_DIR || '.relay-data';
const inData = (name: string) => `${DATA_DIR}/${name}`;
export const PEER_ID_FILE = process.env.PEER_ID_FILE || inData('.relay-peer-id.json');
// Comma-separated list of peer relay multiaddrs (must include /p2p/<peerId> suffix).
// Example: PEER_RELAYS=/dns4/relay2.example.com/tcp/9090/ws/p2p/<peerId2>
export const PEER_RELAYS = (process.env.PEER_RELAYS || '').split(',').filter(Boolean);
export const SIGNING_KEY_FILE = process.env.SIGNING_KEY_FILE || inData('.relay-signing-key.json');
export const FACE_DB_FILE = process.env.FACE_DB_FILE || inData('.relay-face-db.json');
export const ATTESTER_KEY_FILE = process.env.ATTESTER_KEY_FILE || inData('.relay-attester-key.json');
// Engine-block archive; ARCHIVE=0 disables it (pure relay).
/** The one file of both networks there was until 2027-01-02: never read, only named in the log. */
export const OLD_ENGINE_BLOCKS_FILE = process.env.ENGINE_BLOCKS_FILE || inData('.relay-engine-blocks.bin');
const blocksFileOf = (network: string) => `${OLD_ENGINE_BLOCKS_FILE.replace(/\.bin$/, '')}-${network}.bin`;
/** One file per network, so a testnet reset never opens mainnet's. Fixed here: a name from a topic would let a stranger choose a file. */
export const ENGINE_BLOCKS_FILES = { testnet: blocksFileOf('testnet'), mainnet: blocksFileOf('mainnet') } as const;
// Key-blob archive, so a wiped device can recover with no peer online. Safe to
// serve: a v3 blob needs face+PIN+share, and the share is never in it. HTTP only,
// per-IP limited (G3: the keyblobs gossip topic is gone).
export const KEYBLOBS_FILE = process.env.KEYBLOBS_FILE || inData('.relay-keyblobs.json');
// Recovery shares (v3): the third key factor, nid-bound at store time. ⚠ The most
// sensitive file here after the identity keys — 0o600, never logged, served only
// through the face-gated release endpoint.
export const RECOVERY_SHARES_FILE = process.env.RECOVERY_SHARES_FILE || inData('.relay-recovery-shares.json');
// Account-record archive (G1 directory tier, `/resolve`). Records are
// self-signed by the account's engine key and clients re-verify them.
export const ACCOUNTS_FILE = process.env.ACCOUNTS_FILE || inData('.relay-accounts.json');
// Username registry (attester-enforced): a name belongs to the first HUMAN (nid)
// attested for it; a different human's claim is rejected.
export const USERNAMES_FILE = process.env.USERNAMES_FILE || inData('.relay-usernames.json');
// File-record archive: clients keep only their own records and ask `/files`
// for the rest (src/engine/content/file-index.ts).
export const FILES_FILE = process.env.FILES_FILE || inData('.relay-files.json');
// Owner-signed holder lists of those files (holder-lists.ts, D32 (a)).
export const HOLDER_LISTS_FILE = process.env.HOLDER_LISTS_FILE || inData('.relay-holder-lists.json');
// TURN shared secret, made on the box by the coturn setup (gitignored). Absent =
// no TURN here; /turn-credentials 404s and clients fall back to STUN.
export const TURN_SECRET_FILE = process.env.TURN_SECRET_FILE || inData('.relay-turn-secret');
export const TURN_PORT = Number(process.env.TURN_PORT || 3478);
export const TURN_TTL_SECONDS = 3600;
// TURN address for clients; defaults to the request's Host header (right for
// raw-IP boxes). Set it behind a proxy with a different name.
export const PUBLIC_HOST = process.env.PUBLIC_HOST || '';
// Hostname a TLS proxy on 443 serves this relay under (setup-relay-box.sh writes
// it to ~/.relay-env). Announced to libp2p peers and in /relay-info; empty = a
// bare-IP relay. The proxy must exist: this only advertises it.
export const TLS_HOST = process.env.TLS_HOST || '';
// The first OPERATOR_COUNT accounts attested become "operators", the only ones
// whose signed reset wipes this relay. Re-elected after each wipe.
export const OPERATORS_FILE = process.env.OPERATORS_FILE || inData('.relay-operators.json');
// Current reset epoch — bumped only by an operator-signed reset (generation.ts).
export const GENERATION_FILE = process.env.GENERATION_FILE || inData('.relay-generation.json');
export const RELOAD_LOG_FILE = process.env.RELOAD_LOG_FILE || inData('reload.log');
// D21 referee: the one outcome this relay committed to per send (send-outcomes.ts).
export const SEND_OUTCOMES_FILE = process.env.SEND_OUTCOMES_FILE || inData('.relay-send-outcomes.json');
// D25 referee: per sub-account, the highest checkpoint and the lowest cut this relay signed (sub-cuts.ts).
export const SUB_CUTS_FILE = process.env.SUB_CUTS_FILE || inData('.relay-sub-cuts.json');
export const UNSEEN_LOCKS_FILE = process.env.UNSEEN_LOCKS_FILE || inData('.relay-unseen-locks.json');
// D21's UBI pot: opens, claims and pooled sends, kept apart from the archive (ubi-pot.ts).
export const UBI_POT_FILE = process.env.UBI_POT_FILE || inData('.relay-ubi-pot.json');
// The lists and values this relay signed for the last days, and who was heard today and yesterday (attendance.ts).
export const ATTENDANCE_FILE = process.env.ATTENDANCE_FILE || inData('.relay-attendance.json');
export const HEARD_FILE = process.env.HEARD_FILE || inData('.relay-heard.json');
export const OPEN_LOG_FILE = process.env.OPEN_LOG_FILE || inData('.relay-open-log.json');
export const VOTES_FILE = process.env.VOTES_FILE || inData('.relay-votes.json');
export const LABELS_FILE = process.env.LABELS_FILE || inData('.relay-labels.json');
export const GIVES_FILE = process.env.GIVES_FILE || inData('.relay-gives.json');
export const PRESENCE_HISTORY_FILE = process.env.PRESENCE_HISTORY_FILE || inData('.relay-presence-history.json');
// The drawn people's results of today and yesterday (day-checks.ts).
export const DAY_CHECKS_FILE = process.env.DAY_CHECKS_FILE || inData('.relay-day-checks.json');
// Who keeps what for whom, the shelves and statements of the period, and what closed periods pay (day-pay.ts).
export const OWN_CHECKS_FILE = process.env.OWN_CHECKS_FILE || inData('.relay-own-checks.json');
export const DAY_PAY_FILE = process.env.DAY_PAY_FILE || inData('.relay-day-pay.json');
/** `/log-reload` bounds — see the handler. */
export const RELOAD_LOG_MAX_LINE = 1_024;
export const RELOAD_LOG_MAX_BYTES = 1_048_576;
export const OPERATOR_COUNT = 3;
export const ARCHIVE_ENABLED = process.env.ARCHIVE !== '0';
// Per-block/per-request logs only with DEBUG_ARCHIVE=1; startup and reset lines always.
const DEBUG_ARCHIVE = process.env.DEBUG_ARCHIVE === '1';
export const dlog = (...args: unknown[]) => { if (DEBUG_ARCHIVE) console.log(...args); };

/**
 * The client address every per-IP limit keys on honours `X-Forwarded-For` only
 * from loopback or these (rate-limit.ts → isTrustedProxy).
 */
export const TRUSTED_PROXIES = new Set((process.env.TRUSTED_PROXIES || '').split(',').map(s => s.trim()).filter(Boolean));

// Max accounts per face: mainnet 1 (one-human-one-account), testnet 3. Slots are
// provisional until the open block lands (FACE_USE_TTL_MS). FACE_MAX_TESTNET
// overrides (2 makes the limit testable in 3 enrollments).
export const FACE_MAX = { testnet: Number(process.env.FACE_MAX_TESTNET) || 3, mainnet: 1 };

// D14 judge: worker processes (= concurrent checks). Each holds its own models,
// 300–424 MB peak MEASURED (d0-d14 §3.2), so a 2 GB box beside the relay fits
// one or two. JUDGE=0: this relay does not judge (it then cannot attest).
export const JUDGE_ENABLED = process.env.JUDGE !== '0';
export const JUDGE_WORKERS = Math.max(1, Math.floor(Number(process.env.JUDGE_WORKERS) || 1));
export const JUDGE_QUEUE_MAX = Number(process.env.JUDGE_QUEUE_MAX) > 0 ? Math.floor(Number(process.env.JUDGE_QUEUE_MAX)) : undefined;

// One owner: the client's topic module (pure — no libp2p, no browser).
export { PROTOCOL_VERSION } from '../src/network/p2p/topics.js';

/** Parse the network segment from a topic: neuronchain/{version}/{network}/... */
export function networkFromTopic(topic: string) {
  const parts = topic.split('/');
  return parts.length > 2 ? parts[2] : 'testnet';
}
