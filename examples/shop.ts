/** An app that asks the person's signer. Outside this repository: `import … from 'neuron-web/connect'` after `npm run build:lib`. */
import { NeuronConnect, NeuronError, parseUNIT } from 'neuron-web/connect';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const log = (line: string) => $('log').append(`${line}\n`);

// On the real network leave `signer` out, or let the person type the address of theirs.
const signer = new NeuronConnect({ appName: 'The shop', signer: `${location.protocol}//localhost:${location.port}/connect.html` });

/** An order has one id, kept until it is paid: asked twice, it is still paid once. */
const order = () => { const id = sessionStorage.getItem('order') ?? crypto.randomUUID(); sessionStorage.setItem('order', id); return id; };

const said = (e: unknown) => {
  if (!(e instanceof NeuronError)) throw e;
  log(e.code === 'USER_REJECTED' ? 'The person said no.' : e.code === 'UNCERTAIN' ? 'Not known yet whether it was paid. Press the button again to find out.' : `${e.code}: ${e.message}`);
};

$('connect').onclick = async () => {
  try {
    const me = await signer.connect(['account.read', 'payments.send']);
    $('who').textContent = `Connected: ${me.username}`;
    $<HTMLButtonElement>('buy').disabled = false;
  } catch (e) { said(e); }
};

$('buy').onclick = async () => {
  try {
    const { hash } = await signer.request({ type: 'send', to: $<HTMLInputElement>('to').value, amountMilli: String(parseUNIT('1.5')) }, order());
    sessionStorage.removeItem('order');
    log(`Paid: ${hash}`);
  } catch (e) {
    // Refused for certain: the next press is a new order. After UNCERTAIN the same id is asked again.
    if (e instanceof NeuronError && e.code !== 'UNCERTAIN') sessionStorage.removeItem('order');
    said(e);
  }
};
