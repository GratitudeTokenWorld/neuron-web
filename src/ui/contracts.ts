/**
 * Contracts tab — deliberate deferred stubs (no VM by design), plus the template buttons.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { $, escHtml, fmtTime, jsArg, toast, trunc } from './dom';
import { resolveName } from './names';
import { requirePin } from './pin';
import { appState, node } from './state';
import { refreshTransfer } from './transfer-view';

export function refreshContracts() {
  const contractAcctHtml = appState.localAccounts.map((a) => `<option value="${escHtml(a.username)}">${escHtml(a.username)}</option>`).join('');
  ['#contractFrom', '#callFrom'].forEach((sel) => {
    const el = $<HTMLSelectElement>(sel);
    if (el.innerHTML !== contractAcctHtml) {
      const prev = el.value;
      el.innerHTML = contractAcctHtml;
      if (prev && Array.from(el.options).some(o => o.value === prev)) el.value = prev;
    }
  });
  const tbody = $('#contractsList');
  const contracts = Array.from(node.ledger.contracts.entries());
  tbody.innerHTML = contracts.length === 0
    ? '<tr><td colspan="5" style="text-align:center;color:var(--text-muted)">No contracts yet.</td></tr>'
    : contracts.map(([id, c]) => `<tr>
        <td><span class="hash truncate">${escHtml(trunc(id, 14))}</span></td><td>${escHtml(c.name)}</td><td>${resolveName(c.owner)}</td>
        <td>${fmtTime(c.deployedAt)}</td><td><button class="btn btn-outline" onclick="document.getElementById('callContractId').value='${jsArg(id)}'">Call</button></td>
      </tr>`).join('');
}

export function wireContracts(): void {
  $('#btnDeployContract').addEventListener('click', async () => {
    const from = $<HTMLSelectElement>('#contractFrom').value;
    const name = $<HTMLInputElement>('#contractName').value.trim();
    const code = $<HTMLTextAreaElement>('#contractCode').value.trim();
    const initArgsStr = $<HTMLInputElement>('#contractInitArgs').value.trim();
    if (!from || !code) { toast('Fill required fields', 'error'); return; }
    const sender = appState.localAccounts.find((a) => a.username === from);
    if (!sender) { toast('Account not found', 'error'); return; }

    if (!await requirePin(sender)) return;

    const deployResult = await node.ledger.createDeploy(sender.pub, name || 'Unnamed', code, sender.keys);
    if (deployResult.error) { toast(deployResult.error, 'error'); return; }
    const sub = await node.submitBlock(deployResult.block!);
    if (!sub.success) { toast(`Deploy failed: ${sub.error}`, 'error'); return; }

    const contractId = deployResult.block!.hash;

    if (initArgsStr) {
      let initArgs: unknown[];
      try { initArgs = JSON.parse(initArgsStr); } catch { toast('Deployed, but constructor args are invalid JSON - call init() manually', 'error'); refreshContracts(); return; }
      if (!Array.isArray(initArgs)) { toast('Deployed, but constructor args must be a JSON array - call init() manually', 'error'); refreshContracts(); return; }
      const callResult = await node.ledger.createCall(sender.pub, contractId, 'init', initArgs, sender.keys);
      if (callResult.error) { toast(`Deployed but init() failed: ${callResult.error}`, 'error'); refreshContracts(); return; }
      const callSub = await node.submitBlock(callResult.block!);
      if (callSub.success) { toast('Contract deployed and initialised', 'success'); }
      else { toast(`Deployed but init() failed: ${callSub.error}`, 'error'); }
    } else {
      toast('Contract deployed', 'success');
    }

    refreshContracts();
    refreshTransfer();
  });

  $('#btnCallContract').addEventListener('click', async () => {
    const contractId = $<HTMLInputElement>('#callContractId').value.trim();
    const method = $<HTMLInputElement>('#callMethod').value.trim();
    const from = $<HTMLSelectElement>('#callFrom').value;
    const argsStr = $<HTMLInputElement>('#callArgs').value.trim();
    if (!contractId || !method || !from) { toast('Fill all fields', 'error'); return; }
    const sender = appState.localAccounts.find((a) => a.username === from);
    if (!sender) { toast('Account not found', 'error'); return; }
    let args: unknown[];
    try { args = JSON.parse(argsStr || '[]'); } catch { toast('Invalid JSON', 'error'); return; }
    const result = await node.ledger.createCall(sender.pub, contractId, method, args, sender.keys);
    if (result.error) { toast(result.error, 'error'); return; }
    const sub = await node.submitBlock(result.block!);
    if (sub.success) { toast(`Called "${method}"`, 'success'); }
    else { toast(`Failed: ${sub.error}`, 'error'); }
  });
}

const TOKEN_TEMPLATE_NAME = 'SimpleToken';
const TOKEN_TEMPLATE_CODE = `// Simple fungible token (ERC-20 style)
// Deploy with: init("MyToken", "MTK", 1000000)
function init(name, symbol, totalSupply) {
  if (state.initialized) return { error: 'already initialized' };
  state.name = name;
  state.symbol = symbol;
  state.totalSupply = totalSupply;
  state.balances = {};
  state.balances[caller] = totalSupply;
  state.initialized = true;
  return { name, symbol, totalSupply };
}
function transfer(to, amount) {
  if (!state.balances[caller] || state.balances[caller] < amount)
    return { error: 'insufficient balance' };
  state.balances[caller] -= amount;
  state.balances[to] = (state.balances[to] || 0) + amount;
  return { success: true, from: caller, to, amount };
}
function balanceOf(address) {
  return { address, balance: state.balances[address] || 0 };
}
function getInfo() {
  return { name: state.name, symbol: state.symbol, totalSupply: state.totalSupply };
}`;

const NFT_TEMPLATE_NAME = 'NFTCollection';
const NFT_TEMPLATE_CODE = `// NFT Collection (ERC-721 style)
// Deploy with:  init("My Collection", "MNFT")
// Mint with:    mint("My artwork title", "<content-cid>")
// Transfer with: transfer(1, "recipient_pub_key")
function init(name, symbol) {
  if (state.initialized) return { error: 'already initialized' };
  state.name = name;
  state.symbol = symbol;
  state.tokens = {};
  state.nextId = 1;
  state.initialized = true;
  return { name, symbol };
}
function mint(metadata, cid) {
  const id = state.nextId++;
  state.tokens[id] = {
    owner: caller,
    metadata,
    cid,      // content CID (image, video, etc.)
    mintedAt: Date.now()
  };
  return { tokenId: id, owner: caller, cid };
}
function transfer(tokenId, to) {
  const token = state.tokens[tokenId];
  if (!token) return { error: 'token not found' };
  if (token.owner !== caller) return { error: 'not the owner' };
  const prev = token.owner;
  token.owner = to;
  return { success: true, tokenId, from: prev, to };
}
function ownerOf(tokenId) {
  const t = state.tokens[tokenId];
  return t ? { tokenId, owner: t.owner } : { error: 'not found' };
}
function tokenInfo(tokenId) {
  return state.tokens[tokenId] || { error: 'not found' };
}
function myTokens() {
  return Object.entries(state.tokens)
    .filter(([, t]) => t.owner === caller)
    .map(([id, t]) => ({ tokenId: Number(id), ...t }));
}
function totalSupply() {
  return { total: Object.keys(state.tokens).length };
}`;

export function wireContractTemplates(): void {
  $('#btnLoadTokenExample')?.addEventListener('click', () => {
    $<HTMLInputElement>('#contractName').value = TOKEN_TEMPLATE_NAME;
    $<HTMLTextAreaElement>('#contractCode').value = TOKEN_TEMPLATE_CODE;
    toast('Token template loaded', 'info');
  });

  $('#btnLoadNFTExample')?.addEventListener('click', () => {
    $<HTMLInputElement>('#contractName').value = NFT_TEMPLATE_NAME;
    $<HTMLTextAreaElement>('#contractCode').value = NFT_TEMPLATE_CODE;
    toast('NFT template loaded', 'info');
  });
}
