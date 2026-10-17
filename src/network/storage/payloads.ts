/**
 * The strings cache, replace and delete requests are signed over — one builder
 * for signer and verifier (SCREENING.md §3). Signing itself is storage-signing.ts.
 * ⚠ node.ts still builds the delete payload by hand for `publishDeleteRequest`.
 */

export const cachePayload = (cid: string, uploaderPub: string, timestamp: number): string =>
  `cache:${cid}:${uploaderPub}:${timestamp}`;

export const replacePayload = (oldCid: string, newCid: string, ownerPub: string, timestamp: number): string =>
  `replace:${oldCid}:${newCid}:${ownerPub}:${timestamp}`;

export const deletePayload = (cids: readonly string[], ownerPub: string, timestamp: number): string =>
  `delete:${cids.join(',')}:${ownerPub}:${timestamp}`;
