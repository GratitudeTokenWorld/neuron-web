/** The start page of `npm run devnet`. */
const $ = (id: string) => document.getElementById(id)!;

for (const [id, page] of [['shop', 'shop.html'], ['jar', 'tip-jar.html']] as const) {
  ($(id) as HTMLAnchorElement).href = `${location.protocol}//127.0.0.1:${location.port}/examples/${page}`;
}
if (location.hostname !== 'localhost') location.hostname = 'localhost';   // where the signer keeps its accounts

$('person').onclick = () => {
  localStorage.setItem('neuron_test_face', crypto.randomUUID());   // a made-up face; only a local network takes it
  location.href = '/';
};
