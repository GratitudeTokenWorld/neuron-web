/** An app with an account of its own. Outside this repository: `neuron-web/api` and `neuron-web/connect` after `npm run build:lib`. */
import { NeuronChainAPI, NeuronError, formatUNIT } from 'neuron-web/api';
import { NeuronConnect } from 'neuron-web/connect';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const log = (line: string) => $('log').append(`${line}\n`);
const say = (e: unknown) => log(e instanceof NeuronError ? `${e.code}: ${e.message}` : String(e));

const api = new NeuronChainAPI('testnet');
await api.start();

// Its key is made here and stays here. ⚠ Kept before anything else, and never used in two places at once: that freezes the account.
const KEPT = 'tip-jar';
type Device = Awaited<ReturnType<NeuronChainAPI['createDeviceKey']>> & { answer?: string };
const kept = localStorage.getItem(KEPT);
const device: Device = kept ? JSON.parse(kept) as Device : await api.createDeviceKey('tip-jar');
const keep = () => localStorage.setItem(KEPT, JSON.stringify(device));
keep();

async function join(answer: string): Promise<void> {
  try {
    const me = await api.joinAsDevice({ ...device, answer });
    device.answer = answer;
    keep();
    $('join').hidden = true;
    const show = () => { const { username, balance } = api.getAccount(me); $('state').textContent = `${username ?? me} has ${balance === undefined ? 'an unknown sum' : `${formatUNIT(balance)} UNIT`}`; };
    show();
    api.on('auto:received', async ({ from, to, amount }) => {
      if (to !== me) return;
      log(`Received ${formatUNIT(amount)} UNIT`);
      try { if (amount >= 2) { await api.send({ from: me, to: from, amount: Math.floor(amount / 2) }); log('Half of it went back'); } } catch (e) { say(e); }
      show();
    });
  } catch (e) { say(e); $('join').hidden = false; }
}

$('code').textContent = device.code;
$<HTMLTextAreaElement>('request').value = device.request;
$('take').onclick = () => join($<HTMLInputElement>('answer').value);
$('ask').onclick = async () => {
  const signer = new NeuronConnect({ appName: 'The tip jar', signer: `${location.protocol}//localhost:${location.port}/connect.html` });
  try {
    await signer.connect(['devices.manage']);
    const { answer } = await signer.request({ type: 'device.approve', request: device.request });
    await join(answer);
  } catch (e) { say(e); } finally { signer.close(); }
};

if (device.answer) await join(device.answer); else { $('join').hidden = false; $('state').textContent = 'Not joined yet.'; }
