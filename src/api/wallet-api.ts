/**
 * WalletAPI — a person's accounts on their own device: sign-up, recovery, PIN, face, devices, and the keys, which stay in here.
 *
 *   const wallet = new WalletAPI('testnet');
 *   await wallet.start();
 *   const me = await wallet.signUp('maria', person);
 *   await wallet.unlock(me.pub, '1234');
 *   await wallet.api.send({ from: me.pub, to: 'luci', amount: parseUNIT('1.5') });
 *
 * For programs a person trusts with their keys: a wallet, the signing page, this app. Any other app takes
 * {@link NeuronChainAPI}, which never sees a PIN or a face. `person` is what only the person can do, as this class asks for
 * it ({@link Person}). A method returns its result or throws a NeuronError.
 */
import type { NetworkType } from '../core/dag-ledger';
import { approveDevice, awaitDevice, type DeviceCode, type DeviceRequest, joinAccount, newDeviceCode, refuseDevice, whoseCode } from '../app/device-link';
import { addDevice, approveServer, revokeDevice } from '../app/devices';
import { encodeBackupKey } from '../app/backup-key';
import { Labels, type LabelSubject, loadFilter, type OwnLabel, saveFilter } from '../app/labels';
import type { KV } from '../app/device-seal';
import { NeuronError } from '../app/errors';
import {
  FaceCheckError, type CameraRun, type FaceFailure, type JudgedCapture, type JudgedRebind, type JudgedRecovery, type Person, type PinAnswer, type Refused, type Step,
} from '../app/person';
import type { PinState } from '../app/pins';
import { importBackupKey, recover } from '../app/recovery';
import { changeFace, changePin } from '../app/security';
import { type Log, Session } from '../app/session';
import { type NewAccount, signUp } from '../app/signup';
import type { EndedVote, HowCounted, OpenVote, VoteOverview, VoteQuestion, WaitingProposal } from '../app/votes';
import { actionFor, FEW, type Action, type Label, type LabelFilter, LABELS, MAX_HIDDEN } from '../engine/core/label';
import { type JoinRequest, joinFingerprint, parseJoinRequest } from '../engine/core/join-request';
import { LOGIN_FOR_MS, type LoginProof, signLogin } from '../connect/protocol';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { NeuronNode } from '../network/node';
import { signerFor } from '../app/wallet';
import { NeuronChainAPI } from './neuronchain-api';

export { FaceCheckError, LABELS, MAX_HIDDEN, actionFor as labelAction, FEW as LABELS_FEW };
export type { Action as LabelAction, Label, LabelFilter, LabelSubject, OwnLabel, DeviceCode, DeviceRequest, LoginProof, CameraRun, FaceFailure, JudgedCapture, JudgedRebind, JudgedRecovery, KV, Log, NewAccount, Person, PinAnswer, PinState, Refused, Step, EndedVote, HowCounted, OpenVote, VoteOverview, VoteQuestion, WaitingProposal };

export interface OwnAccount { pub: string; username: string; createdAt: number; /** A device of another account of the same person. */ isDevice: boolean }
/** What a server asks for. `code` is on its screen too: approve only if they are the same. */
export interface ServerRequest { name: string; code: string }

export interface WalletOptions {
  /** Where the sealed accounts are kept; the browser's localStorage unless given. */
  store?: KV;
  /** Lines for whoever looks into a problem. Never a key, PIN or face. */
  log?: Log;
}

export class WalletAPI {
  /** Everything an account does once it is here. */
  readonly api: NeuronChainAPI;
  private readonly session: Session;
  private readonly labels: Labels;
  private readonly settings: KV;

  constructor(network: NetworkType | NeuronNode = 'testnet', { store = localStorage, log = () => {} }: WalletOptions = {}) {
    const node = typeof network === 'string' ? new NeuronNode(network) : network;
    this.api = new NeuronChainAPI(node);
    this.session = new Session(node, store, log);
    this.labels = new Labels(node);
    this.settings = store;
  }

  // ── This device ───────────────────────────────────────────────────────────

  /** Reads the accounts kept on this device, without connecting. {@link start} does it too. */
  load(): Promise<void> { return this.session.wallet.load(); }
  /** Connects with every account kept here. Instead of `api.start()`, which knows none of them. */
  start(): Promise<void> { return this.session.start(); }
  /** Leaves the network. The accounts stay. */
  stop(): Promise<void> { return this.session.stop(); }
  /** The accounts kept on this device. */
  listAccounts(): OwnAccount[] {
    const { ledger } = this.session.node;
    return this.session.wallet.accounts.map(({ pub, username, createdAt }) => ({ pub, username, createdAt, isDevice: ledger.isSubAccount(pub) }));
  }
  /** Takes an account off this device; it still exists. Without its face and PIN or its backup key it is lost. */
  async removeAccount(pub: string): Promise<void> {
    this.session.wallet.get(pub);
    this.session.pins.forget(pub);
    await this.session.wallet.remove(pub);
  }
  /**
   * Clears this device: accounts, chains, files. Only on the test network. If the first account here is one of the
   * network's operators, the whole test network is reset, and the result is true.
   */
  async reset(): Promise<boolean> {
    if (this.api.network !== 'testnet') throw new NeuronError('NOT_PERMITTED', 'Reset is available on testnet only');
    return this.session.reset();
  }
  /** After the event `generation:reset`: clears what belonged to the old network. */
  wipe(): Promise<void> { return this.session.wipe(); }

  // ── The PIN ───────────────────────────────────────────────────────────────

  /** Must the PIN be asked for? */
  pinState(pub: string): Promise<PinState> { return this.session.pins.state(pub); }
  /** The PIN then counts for five minutes. After a few wrong ones none is taken for a while, longer each time. */
  unlock(pub: string, pin: string): Promise<void> { return this.session.pins.unlock(pub, pin); }
  /** Forgets that the PIN was entered. */
  lock(pub?: string): void { this.session.pins.forget(pub); }

  // ── Accounts ──────────────────────────────────────────────────────────────

  /** A new account: a face check by the relays, then a PIN. One person, one account. */
  signUp(username: string, person: Person): Promise<NewAccount> { return signUp(this.session, person, username); }
  /** Brings an account back by its PIN and face. Returns its public key. */
  recover(username: string, person: Person): Promise<string> { return recover(this.session, person, username); }
  /** Brings an account back by its backup key. Returns its public key. */
  importBackupKey(username: string, backupKey: string): Promise<string> { return importBackupKey(this.session, username, backupKey); }
  /** The two private keys as one text. Needs the PIN. Whoever has it has the account. */
  async exportBackupKey(pub: string): Promise<string> {
    await this.session.pins.require(pub);
    return encodeBackupKey(this.session.wallet.get(pub).keys);
  }
  /** Another PIN. Needs the present one. */
  changePin(pub: string, person: Person): Promise<void> { return changePin(this.session, person, pub); }
  /** The face as it is now, beside the one the relays have. Needs the PIN. */
  changeFace(pub: string, person: Person): Promise<void> { return changeFace(this.session, person, pub); }

  /**
   * Proves to the server of an app who this is, for `verifyLogin` of `neuron-web/connect`. `origin`: the app's address as the browser
   * states it, never as the app does. `nonce`: from that server, used once.
   */
  signIn(pub: string, o: { origin: string; nonce: string }): Promise<LoginProof> {
    const { keys, username } = this.session.wallet.get(pub);
    return Promise.resolve(signLogin({ network: this.api.network, origin: o.origin, pub, username, nonce: o.nonce, expiresAt: Date.now() + LOGIN_FOR_MS }, engineKeysFromAppPrivate(keys.priv).priv));
  }

  // ── Devices ───────────────────────────────────────────────────────────────

  /** An account of its own for a device, named `label.username`, whose key is made here. Needs the PIN. */
  addDevice(pub: string, label: string): Promise<{ pub: string; username: string }> { return addDevice(this.session, pub, label); }
  /**
   * To add another phone or computer: a code it must be shown, as a picture or inside a link. Good for ten minutes. Needs the PIN.
   * Then {@link awaitDevice}, compare the codes, and {@link approveDevice} or {@link refuseDevice}.
   */
  newDeviceCode(pub: string): Promise<DeviceCode> { return newDeviceCode(this.session, pub); }
  /** What the other device asks for, once it has read the code. Approve only if `code` is on its screen too. */
  awaitDevice(c: DeviceCode, signal?: AbortSignal): Promise<DeviceRequest> { return awaitDevice(this.session, c, signal); }
  /** Lets it join. Needs the PIN. Where it cannot, the other device is told no. `pub`: the device's key. */
  approveDevice(c: DeviceCode, r: DeviceRequest): Promise<{ username: string; pub: string }> { return approveDevice(this.session, c, r); }
  /** Tells it no. */
  refuseDevice(c: DeviceCode): Promise<void> { return refuseDevice(this.session, c); }
  /** On the new device: whose account a code is for, and the names its devices have (`taken`). Without `username`, no relay knows a name for it. */
  whoseCode(code: string): Promise<{ pub: string; username?: string; taken: string[] }> { return whoseCode(this.session, code); }
  /**
   * On the new device: joins that account under `name` (lowercase letters, digits and hyphens), with a key made here and a new PIN. `onCode` is given what this screen must
   * show while the person approves it on the other one. USER_REJECTED if they say no.
   */
  joinAccount(o: { code: string; name: string; person: Pick<Person, 'newPin'>; onCode: (code: string) => void; signal?: AbortSignal }): Promise<{ pub: string; username: string }> { return joinAccount(this.session, o); }
  /** What a server's join request says, before anything is signed. */
  readServerRequest(request: string): ServerRequest {
    const { request: r, error } = parseJoinRequest(request) as { request?: JoinRequest; error?: string };
    if (!r) throw new NeuronError('INVALID_INPUT', `This is not a server request (${error ?? ''}). Copy the whole line the server printed.`);
    if (r.network !== this.api.network) throw new NeuronError('INVALID_INPUT', `This server is on ${r.network}; you are on ${this.api.network}.`);
    return { name: r.label, code: joinFingerprint(r.child) };
  }
  /** Lets a server join as a device; the answer goes to that server. Needs the PIN. In the result, `pub` is the server's key. */
  approveServer(pub: string, request: string): Promise<{ answer: string; username: string; pub: string }> { return approveServer(this.session, pub, request); }
  /** Cuts a device off for good; what it holds goes to the account. Needs the PIN. `cutAt`: its last block that counts. */
  revokeDevice(pub: string, device: string): Promise<{ cutAt: number }> { return revokeDevice(this.session, pub, device); }

  // ── Votes on new versions ─────────────────────────────────────────────────

  /**
   * What is being voted on, what waits for people to back it, and what has ended, as more than half of the relays say. A vote is open for 30 days. It passes with Yes from more
   * than half of everybody who used the software on 10 of them or voted; who did neither does not count.
   */
  votes(): Promise<VoteOverview> { return this.session.votes.look(); }
  /** Called when the relays were asked again, every few hours. Returns what ends it. */
  onVotes(f: (v: VoteOverview) => void): () => void { return this.session.votes.onChange(f); }
  /** An account's answer, after {@link votes}. It may be changed while the vote is open. */
  vote(pub: string, id: string, yes: boolean): Promise<void> { return this.session.votes.vote(pub, id, yes); }
  /** How an account was counted in a vote that is over, as the relay that counted it proves; for 30 days after the end. Nobody else is told. */
  howCounted(pub: string, id: string): Promise<HowCounted> { return this.session.votes.howCounted(pub, id); }
  /** Proposes a version to everybody. `release`: its git commit or SHA-256. It is voted on once enough people back it. Returns its id. */
  proposeVersion(pub: string, q: { name: string; text: string; release: string }): Promise<string> { return this.session.votes.propose(pub, q); }
  /** Stands behind a proposal: one at a time. If it fails, the next one must wait 60 days, and twice as long each time. */
  backProposal(pub: string, id: string): Promise<void> { return this.session.votes.back(pub, id); }

  // ── Labels ────────────────────────────────────────────────────────────────

  /**
   * Says that an account or a public file shows something: pornography, violence, spam, scam or fake; with `on` false, takes it back. It counts from the next day and ends after 180 days
   * unless it is said again. One person counts once, whichever device they use. Names are not public, but who runs a relay can see them.
   */
  label(pub: string, subject: LabelSubject, label: Label, on = true): Promise<void> { return this.labels.say(signerFor(this.session.wallet.get(pub)), subject, label, on); }
  /** What this account's person has said and not taken back, from any of their devices, and when each ends. */
  myLabels(pub: string): Promise<OwnLabel[]> { return this.labels.mine(signerFor(this.session.wallet.get(pub))); }
  /**
   * What this person wants blurred or hidden, kept on this device: for each label from how many people on, what a publisher says of itself, and accounts hidden whatever anybody says. Until it is changed
   * only the publisher's own word blurs. `labelAction` of this package says what it means for an account or file.
   */
  labelFilter(): LabelFilter { return loadFilter(this.settings); }
  /** Changes it. What cannot be read in it is as it was at the beginning. */
  setLabelFilter(f: LabelFilter): void { saveFilter(this.settings, f); }
  /**
   * Keeps a file of somebody else off this device: what is here of it is served to nobody from now on and gone within a day, and it is not taken in again. Other people's copies
   * stay, and nobody is told why. With `on` false it may be placed here again. The same content published anew has another address.
   */
  refuseFile(cid: string, on = true): Promise<void> { return this.labels.refuse(cid, on); }
  /** The addresses of the files this device refuses. */
  refusedFiles(): string[] { return this.labels.refused(); }
}
