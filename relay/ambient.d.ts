// Ambient types for the relay typecheck (tsconfig.relay.json) only.

// No @types/ws is installed: this is the slice of ws 8.x the smoke hub, the
// judge service and their tests' client sockets call.
declare module 'ws' {
  import type { IncomingMessage } from 'http';
  import type { Duplex } from 'stream';

  export type RawData = Buffer | ArrayBuffer | Buffer[];

  export class WebSocket {
    /** Client side (smoke-hub.test.ts, judge/service.test.ts). */
    constructor(url: string);
    readonly readyState: number;
    ping(): void;
    send(data: string | Uint8Array): void;
    close(code?: number, reason?: string): void;
    on(event: 'open', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    on(event: 'message', listener: (data: RawData, isBinary: boolean) => void): this;
    on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
    once(event: 'open', listener: () => void): this;
    once(event: 'error', listener: (err: Error) => void): this;
    once(event: 'message', listener: (data: RawData, isBinary: boolean) => void): this;
    once(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  }

  export class WebSocketServer {
    constructor(options: { noServer: boolean; maxPayload?: number });
    on(event: 'connection', listener: (socket: WebSocket, request: IncomingMessage) => void): this;
    emit(event: 'connection', socket: WebSocket, request: IncomingMessage): boolean;
    handleUpgrade(
      request: IncomingMessage, socket: Duplex, head: Buffer,
      callback: (socket: WebSocket, request: IncomingMessage) => void,
    ): void;
  }
}

// src/network/account-resolver.ts is shared with the browser and guards
// `typeof window !== 'undefined'`; under Node that guard is always false.
declare const window: { location: { hostname: string } } | undefined;

// src/network/recovery-share.ts (imported by relay/judge tests) names WebCrypto's
// DOM types; under Node's lib they live on `crypto.webcrypto`.
type CryptoKey = import('crypto').webcrypto.CryptoKey;
type CryptoKeyPair = import('crypto').webcrypto.CryptoKeyPair;
type BufferSource = import('crypto').webcrypto.BufferSource;
