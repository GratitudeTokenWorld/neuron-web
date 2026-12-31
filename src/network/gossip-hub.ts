/**
 * A relay is the hub of its clients: they are linked to it alone, so what it does not hand on, nobody does. Two rules
 * of gossipsub are for a mesh of equals and lose messages in a star (MEASURED on 127.0.0.1, scripts/gossip-delay.mts):
 * a node hands a message at once to some 6-12 peers only, and tells a random few of the rest at its next one-second
 * beat; and a DIRECT PEER is never among the first. With each client naming its relay a direct peer, 30 clients on one
 * topic missed 43 % of the messages, and the rest took a median of 1.3 s; with these options and no direct peer, 0 and 9 ms.
 */
import type { GossipSub } from '@chainsafe/libp2p-gossipsub';

/** For the relay: every subscriber in its mesh. Above the connections it takes (libp2p's default 300); if that is raised past this, raise this. */
export const RELAY_MESH = { D: 1024, Dlo: 1024, Dhi: 1024 } as const;

/** What of gossipsub's inside is used below; gossip-hub.test.ts fails when a new version moves it. */
interface Inside {
  mesh: Map<string, Set<string>>;
  backoff: Map<string, Map<string, number>>;
  streamsOutbound: Map<string, unknown>;
  score: { score(id: string): number; graft(id: string, topic: string): void };
  sendGraft(id: string, topic: string): void;
}

/**
 * For the relay: takes a new subscriber into the mesh now, not at the next beat. A message in between would reach it by
 * neither way, for the beat adds it to the mesh and then tells only those outside it. The rules of the beat's own
 * grafting are kept: no peer it is backing off from, none with a negative score.
 */
export function graftSubscriber(pubsub: unknown, id: string, topic: string, now = Date.now()): boolean {
  const g = pubsub as Inside;
  const mesh = g.mesh.get(topic);
  if (!mesh || mesh.has(id) || mesh.size >= RELAY_MESH.D || !g.streamsOutbound.has(id)) return false;
  if ((g.backoff.get(topic)?.get(id) ?? 0) > now || g.score.score(id) < 0) return false;
  g.score.graft(id, topic);
  mesh.add(id);
  g.sendGraft(id, topic);
  return true;
}

/** For the relay: joins the topics its peers join, where `mirror` says so, and takes each subscriber in at once. */
export function followSubscribers(pubsub: Pick<GossipSub, 'addEventListener' | 'subscribe'>, mirror: (topic: string) => boolean): void {
  pubsub.addEventListener('subscription-change', (evt) => {
    for (const { topic, subscribe } of evt.detail.subscriptions) {
      if (!subscribe) continue;
      if (mirror(topic)) {
        try { pubsub.subscribe(topic); } catch { /* already subscribed */ }
      }
      const id = evt.detail.peerId.toString(), inside = pubsub as unknown as Inside;
      // One that subscribes as it connects is heard before the stream back to it is open: a few tries, then the beat has it.
      const take = (tries: number) => {
        if (inside.streamsOutbound.has(id) || tries === 0) { graftSubscriber(pubsub, id, topic); return; }
        const t = setTimeout(() => take(tries - 1), 25);
        (t as { unref?: () => void }).unref?.();
      };
      take(20);
    }
  });
}
