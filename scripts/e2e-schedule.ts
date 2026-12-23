/**
 * Local end-to-end for "send privately": deposit -> prove the withdrawal now -> the relayer delivers it later.
 * Covers delayed delivery (token and SOL), cancel, a tampered request, and the fast path.
 * Run the relayer with short windows, e.g. STANDARD_MIN_SEC=5 STANDARD_MAX_SEC=12 SCHEDULER_MS=2000:
 *   RPC_URL=http://127.0.0.1:8899 RELAYER_URL=http://127.0.0.1:8787 npx tsx scripts/e2e-schedule.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createInitializeMintInstruction, createMintToInstruction, getAccount, getAssociatedTokenAddressSync, getMintLen } from '@solana/spl-token';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, VersionedTransaction, sendAndConfirmTransaction } from '@solana/web3.js';
import nacl from 'tweetnacl';
import { ShieldPool } from '../sdk/src/pool';
import { fetchGlobalConfig, getProgram, initializeIx, updateGlobalConfigIx } from '../sdk/src/program';
import { SOL_MINT } from '../sdk/src/utxo';

const here = path.dirname(fileURLToPath(import.meta.url));
const RPC_URL = process.env.RPC_URL ?? 'http://127.0.0.1:8899';
const RELAYER_URL = process.env.RELAYER_URL ?? 'http://127.0.0.1:8787';
const KEYS = process.env.KEYS_DIR ?? path.resolve(here, '../../keys/pool');
const artifacts = { wasm: path.resolve(here, '../circuits/transaction2.wasm'), zkey: path.resolve(here, '../circuits/transaction2.zkey') };
const load = (f: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(KEYS, f), 'utf8'))));
const connection = new Connection(RPC_URL, 'confirmed');
const deployer = load('deployer.json');
const relayerKp = load('relayer.json');
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const check = (ok: boolean, what: string) => { if (!ok) throw new Error('CHECK FAILED: ' + what); log('  ok:', what); };
const unit = 1_000_000n;

async function airdrop(pk: PublicKey, sol: number) { await connection.confirmTransaction(await connection.requestAirdrop(pk, sol * LAMPORTS_PER_SOL), 'confirmed'); }
async function tokenBalance(mint: PublicKey, owner: PublicKey): Promise<bigint> {
  try { return (await getAccount(connection, getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM_ID), 'confirmed', TOKEN_PROGRAM_ID)).amount; } catch { return 0n; }
}
async function signAndSendV(tx: VersionedTransaction, kp: Keypair) { tx.sign([kp]); const sig = await connection.sendTransaction(tx); await connection.confirmTransaction(sig, 'confirmed'); return sig; }
async function deposit(A: ShieldPool, mint: PublicKey, amount: bigint, kp: Keypair) {
  const before = A.balance(mint) + A.heldBalance(mint);
  await signAndSendV(await A.buildDepositTx(mint, amount, kp.publicKey), kp);
  for (let i = 0; i < 30; i++) { await sleep(1000); await A.sync(mint); if (A.balance(mint) + A.heldBalance(mint) > before) return; }
  throw new Error('deposit never indexed');
}
async function waitDelivered(A: ShieldPool, id: string, maxSec: number) {
  for (let i = 0; i < maxSec; i++) {
    const d = await A.relayer.scheduled(id);
    if (d.status === 'delivered') return d;
    if (d.status !== 'pending') throw new Error(`delivery ${d.status}: ${d.error}`);
    await sleep(1000);
  }
  throw new Error('delivery still pending after ' + maxSec + 's');
}

async function main() {
  const program = getProgram(connection);
  if (!(await fetchGlobalConfig(program))) {
    await sendAndConfirmTransaction(connection, new Transaction().add(await initializeIx(program, deployer.publicKey, 30)), [deployer]);
    await sendAndConfirmTransaction(connection, new Transaction().add(await updateGlobalConfigIx(program, deployer.publicKey, { feeRecipient: relayerKp.publicKey })), [deployer]);
    log('program initialized');
  }
  const windows = await fetch(RELAYER_URL + '/schedule/windows').then((r) => r.json());
  log('relayer windows', JSON.stringify(windows));

  const alice = Keypair.generate();
  await airdrop(alice.publicKey, 20);
  const A = await ShieldPool.init({ connection, relayerUrl: RELAYER_URL, artifacts });
  await A.unlock(alice.publicKey, async (m) => nacl.sign.detached(m, alice.secretKey));

  // a fresh SPL token and its pool
  const mintKp = Keypair.generate();
  const mint = mintKp.publicKey;
  const ata = getAssociatedTokenAddressSync(mint, alice.publicKey, false, TOKEN_PROGRAM_ID);
  await sendAndConfirmTransaction(connection, new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: deployer.publicKey, newAccountPubkey: mint, space: getMintLen([]), lamports: await connection.getMinimumBalanceForRentExemption(getMintLen([])), programId: TOKEN_PROGRAM_ID }),
    createInitializeMintInstruction(mint, 6, deployer.publicKey, null, TOKEN_PROGRAM_ID),
    createAssociatedTokenAccountIdempotentInstruction(deployer.publicKey, ata, alice.publicKey, mint, TOKEN_PROGRAM_ID),
    createMintToInstruction(mint, ata, deployer.publicKey, 1_000_000n * unit, [], TOKEN_PROGRAM_ID),
  ), [deployer, mintKp]);
  await signAndSendV(await A.createPoolTx(mint, alice.publicKey), alice);
  await A.relayer.registerPool(mint.toBase58());
  for (let i = 0; ; i++) { const p = await A.pool(mint); if (p?.alt) break; if (i > 40) throw new Error('pool never provisioned'); await sleep(1000); }
  log('pool ready');

  await deposit(A, mint, 1000n * unit, alice);
  await deposit(A, mint, 500n * unit, alice);
  const start = A.balance(mint);
  log('private balance', start / unit);

  log('=== 1. delayed delivery (standard) ===');
  const fresh1 = Keypair.generate().publicKey;
  const p1 = await A.prepareWithdraw(mint, 300n * unit, fresh1);
  const s1 = await A.scheduleWithdraw(p1, 'standard');
  const wait1 = Math.round((s1.delivery.notBefore - Date.now()) / 1000);
  log('scheduled', s1.delivery.id.slice(0, 8) + '…', 'in', wait1, 's');
  check(s1.delivery.status === 'pending' && wait1 > 0, 'delivery is pending with a time in the future');
  check(await tokenBalance(mint, fresh1) === 0n, 'nothing has arrived yet');
  await A.sync(mint);
  check(A.heldBalance(mint) > 0n && A.balance(mint) === start - A.heldBalance(mint), 'the committed note stays out of the balance after a sync');
  const d1 = await waitDelivered(A, s1.delivery.id, wait1 + 60);
  log('delivered', d1.signature);
  check(Date.now() >= s1.delivery.notBefore, 'not delivered before its time');
  check(await tokenBalance(mint, fresh1) === 300n * unit, 'recipient got exactly 300');
  // delivered: no unhold, the next sync sees the inputs spent on chain
  await sleep(1500);
  await A.sync(mint);
  check(A.balance(mint) === start - 300n * unit - p1.fee, 'balance = start - amount - fee, change note came back');
  const afterOne = A.balance(mint);

  log('=== 2. cancel ===');
  const fresh2 = Keypair.generate().publicKey;
  const p2 = await A.prepareWithdraw(mint, 200n * unit, fresh2);
  const s2 = await A.scheduleWithdraw(p2, 'max');
  check(s2.delivery.notBefore - Date.now() > 60_000, 'max mode waits much longer');
  const c2 = await A.relayer.cancelScheduled(s2.delivery.id);
  check(c2.status === 'cancelled', 'relayer reports cancelled');
  A.unhold(s2.nullifiers);
  await A.sync(mint);
  check(A.balance(mint) === afterOne, 'coins are back in the private balance');
  await sleep(5000);
  check((await A.relayer.scheduled(s2.delivery.id)).status === 'cancelled' && (await tokenBalance(mint, fresh2)) === 0n, 'a cancelled delivery is never sent');
  let again = false;
  try { await A.relayer.cancelScheduled(s1.delivery.id); } catch { again = true; }
  check(again || (await A.relayer.scheduled(s1.delivery.id)).status === 'delivered', 'a delivered send cannot be cancelled');

  log('=== 3. tampered request ===');
  const thief = Keypair.generate().publicKey;
  const p3 = await A.prepareWithdraw(mint, 50n * unit, Keypair.generate().publicKey);
  let rejected = '';
  try { await A.relayer.schedule({ ...p3.request, recipient: thief.toBase58() }, 'standard'); } catch (e) { rejected = String((e as Error).message); }
  check(rejected !== '', 'changing the recipient is rejected: ' + rejected.slice(0, 90));
  rejected = '';
  try { await A.relayer.schedule({ ...p3.request, extAmount: (-60n * unit).toString() }, 'standard'); } catch (e) { rejected = String((e as Error).message); }
  check(rejected !== '', 'changing the amount is rejected: ' + rejected.slice(0, 90));

  log('=== 4. fast path with the same proof ===');
  const to3 = new PublicKey(p3.request.recipient);
  const sig3 = await A.submitPrepared(p3);
  log('fast', sig3);
  check(await tokenBalance(mint, to3) === 50n * unit, 'fast send delivered 50');
  await sleep(1500);
  await A.sync(mint);
  check(A.balance(mint) === afterOne - 50n * unit - p3.fee, 'balance after fast send');

  log('=== 5. replay ===');
  rejected = '';
  try { await A.relayer.schedule(p3.request, 'standard'); } catch (e) { rejected = String((e as Error).message); }
  check(rejected !== '', 'an already-used proof cannot be scheduled: ' + rejected.slice(0, 90));

  log('=== 6. SOL, delayed ===');
  await deposit(A, SOL_MINT, 2n * BigInt(LAMPORTS_PER_SOL), alice);
  const freshSol = Keypair.generate().publicKey;
  const p6 = await A.prepareWithdraw(SOL_MINT, BigInt(LAMPORTS_PER_SOL), freshSol);
  const s6 = await A.scheduleWithdraw(p6, 'standard');
  await waitDelivered(A, s6.delivery.id, Math.round((s6.delivery.notBefore - Date.now()) / 1000) + 60);
  check(await connection.getBalance(freshSol) === LAMPORTS_PER_SOL, 'fresh wallet got exactly 1 SOL without ever holding gas');

  log('SCHEDULE E2E OK');
  process.exit(0);
}

main().catch((e) => { console.error('SCHEDULE E2E FAILED', e?.message ?? e); if (e?.logs) console.error(e.logs.join('\n')); process.exit(1); });
