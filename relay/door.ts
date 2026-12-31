/**
 * How many may come in to libp2p. Behind Caddy every browser arrives from 127.0.0.1 (SUPERNODE.md → TLS), so libp2p's
 * limits per address and on unfinished handshakes are one limit for all: by its defaults ten silent connections, or five
 * new ones a second, keep everybody out. The limit per person is the firewall's, which sees who it is
 * (scripts/neuron-door.nft: 128 open, 20 new a second for one address); these are the box's own. ASSUMED sizes.
 */
export const RELAY_DOOR = {
  /** Open at once. gossip-hub.ts → RELAY_MESH must hold them all. */
  maxConnections: 1_000,
  /** Handshakes not finished; each is given 10 s. */
  maxIncomingPendingConnections: 1_000,
  /** New a second from one address: from Caddy, everyone's. */
  inboundConnectionThreshold: 200,
} as const;
