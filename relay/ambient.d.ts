// Ambient types for the relay typecheck (tsconfig.relay.json) only.

// No @types/ws is installed: this is the slice of ws 8.x the smoke hub calls.
declare module 'ws' {
  import type { IncomingMessage } from 'http';
  import type { Duplex } from 'stream';

  export type RawData = Buffer | ArrayBuffer | Buffer[];

  export class WebSocket {
    readonly readyState: number;
    ping(): void;
    send(data: string): void;
    on(event: 'message', listener: (data: RawData, isBinary: boolean) => void): this;
    on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  }

  export class WebSocketServer {
    constructor(options: { noServer: boolean });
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
