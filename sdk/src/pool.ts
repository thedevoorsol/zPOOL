/**
 * High-level client: unlock, sync notes, deposit (wallet signs), withdraw / send (relayer signs).
 */
import { TOKEN_2022_PROGRAM_ID, calculateEpochFee, createTransferCheckedInstruction, getTransferFeeConfig, unpackMint, type TransferFeeConfig } from '@solana/spl-token';
import { AddressLookupTableAccount, Connection, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, type TransactionInstruction } from '@solana/web3.js';
import {
  AccountRole,
  address as kitAddress,
  appendTransactionMessageInstructions,
  compileTransaction,
  createSolanaRpc,
  createTransactionMessage,
  getTransactionEncoder,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageLoadedAccountsDataSizeLimit,
  type Instruction,
} from '@solana/kit';
import type { Program } from '@coral-xyz/anchor';
import { FIELD_SIZE_BIG, bytesToHex, hexToBytes, poseidonReady } from './crypto.js';
import { extDataHash, type ExtData } from './extdata.js';
import { keyDerivationMessage, keysFromSignature, parseShieldedAddress, shieldedAddress, type ShieldKeys } from './keys.js';
import { encryptNote, tryDecryptNote } from './notes.js';
import { PROGRAM_ID, ata, computeBudgetIx, createPoolIx, getProgram, hookAccounts, nullifierAccounts, transactSolIx, transactSplIx, vaultAta } from './program.js';
import { fieldHashToDecimal, prove, publicAmountField, type Artifacts, type CircuitInput, type OnchainProof } from './prover.js';
import { RelayerApi, type PoolInfo, type RelayerConfig } from './relayerApi.js';
import { SOL_MINT, commitment, mintField, newUtxo, nullifier, type Utxo } from './utxo.js';

export type Progress = { step: string; detail?: string; signature?: string };
export type ProgressCb = (p: Progress) => void;

export type OwnedNote = Utxo & { index: number; spent: boolean; nullifierHex: string; signature: string; /** committed to a scheduled delivery, not yet spent on chain */ held?: boolean; /** set when WE marked it spent (reserved or just relayed); re-verified on the next syncs */ spentAt?: number };
export type PreparedSend = { mint: PublicKey; amount: bigint; fee: bigint; inputs: OwnedNote[]; createdAt: number; request: import('./relayerApi.js').RelayRequest };

/** Hosted defaults: the public relayer and the circuit files served from zpool.fun (immutable, CDN cached). */
export const DEFAULT_RELAYER_URL = 'https://zpool-relayer-production.up.railway.app';
export const DEFAULT_ARTIFACTS: Artifacts = { wasm: 'https://www.zpool.fun/circuits/transaction2.wasm', zkey: 'https://www.zpool.fun/circuits/transaction2.zkey' };

/**
 * Integrator fee, charged on top of the protocol fee, on shields only (the only wallet-signed step).
 * `bps` of the shielded amount goes to `address` (a wallet for SOL pools, the wallet whose token account receives
 * it for SPL pools; that token account must already exist). Adds one instruction, about 50 bytes, to the deposit.
 */
export type PartnerFee = { address: PublicKey; bps: number };
export function partnerFeeAmount(amount: bigint, fee: PartnerFee): bigint { return (amount * BigInt(fee.bps)) / 10000n; }

export class ShieldPool {
  readonly connection: Connection;
  readonly relayer: RelayerApi;
  readonly program: Program;
  readonly artifacts: Artifacts;
  keys: ShieldKeys | null = null;
  private notes = new Map<string, OwnedNote[]>();
  /** nullifiers of notes currently reserved by an in-flight proof (never re-marked unspent by sync) */
  private reserved = new Set<string>();
  private reserve(notes: OwnedNote[]): void { for (const n of notes) { n.spent = true; n.spentAt = Date.now(); this.reserved.add(n.nullifierHex); } }
  private release(notes: OwnedNote[], spentForReal: boolean): void { for (const n of notes) { this.reserved.delete(n.nullifierHex); if (spentForReal) { n.spent = true; n.spentAt = Date.now(); } else { n.spent = false; n.spentAt = undefined; } } }
  /**
   * Notes committed to a scheduled delivery (nullifier hex -> hold expiry, unix ms). They are not on chain as spent
   * yet, so a sync would show them as balance; a hold keeps them out of the balance and out of new proofs until the
   * delivery lands, fails, is cancelled, or the hold expires.
   */
  private holds = new Map<string, number>();
  hold(nullifierHexes: string[], untilMs: number): void { for (const h of nullifierHexes) this.holds.set(h, untilMs); this.applyHolds(); }
  unhold(nullifierHexes: string[]): void {
    for (const h of nullifierHexes) this.holds.delete(h);
    for (const list of this.notes.values()) for (const n of list) if (nullifierHexes.includes(n.nullifierHex) && n.held) { n.held = false; n.spent = false; n.spentAt = undefined; }
  }
  private applyHolds(): void {
    const now = Date.now();
    for (const [h, until] of this.holds) if (until < now) this.holds.delete(h);
    for (const list of this.notes.values()) for (const n of list) {
      if (this.holds.has(n.nullifierHex)) { if (!n.spent || n.spentAt) { n.spent = true; n.spentAt = undefined; n.held = true; } }
      else if (n.held) { n.held = false; n.spent = false; }
    }
  }
  /** Value sitting in notes that are held for a scheduled delivery. */
  heldBalance(mint: PublicKey): bigint {
    return (this.notes.get(mint.toBase58()) ?? []).filter((n) => n.held).reduce((s, n) => s + n.amount, 0n);
  }
  private scanned = new Map<string, number>();
  private cfg: RelayerConfig | null = null;
  private transferFees = new Map<string, { at: number; cfg: TransferFeeConfig | null; epoch: bigint }>();

  /** Optional local spent check: given nullifier hexes, return spent flags without asking any server about them. */
  spentChecker: ((hexes: string[]) => Promise<boolean[]>) | null = null;

  constructor(opts: { connection: Connection; relayerUrl: string; artifacts: Artifacts; programId?: PublicKey }) {
    this.connection = opts.connection;
    this.relayer = new RelayerApi(opts.relayerUrl);
    this.program = getProgram(opts.connection, opts.programId ?? PROGRAM_ID);
    this.artifacts = opts.artifacts;
  }

  static async init(opts: ConstructorParameters<typeof ShieldPool>[0]): Promise<ShieldPool> {
    await poseidonReady();
    return new ShieldPool(opts);
  }

  // ---------- keys ----------
  async unlock(wallet: PublicKey, signMessage: (m: Uint8Array) => Promise<Uint8Array>): Promise<ShieldKeys> {
    const sig = await signMessage(keyDerivationMessage(wallet.toBase58()));
    this.keys = keysFromSignature(wallet.toBase58(), sig);
    this.notes.clear();
    this.scanned.clear();
    return this.keys;
  }
  isUnlocked(): boolean {
    return this.keys !== null;
  }
  shieldedAddress(): string {
    if (!this.keys) throw new Error('locked');
    return shieldedAddress(this.keys);
  }

  // ---------- config / pools ----------
  async config(): Promise<RelayerConfig> {
    if (!this.cfg) this.cfg = await this.relayer.config();
    return this.cfg;
  }
  async pool(mint: PublicKey): Promise<PoolInfo | null> {
    return this.relayer.pool(mint.toBase58());
  }
  async requirePool(mint: PublicKey): Promise<PoolInfo> {
    const p = await this.pool(mint);
    if (!p) throw new Error(`no pool for ${mint.toBase58()} yet`);
    return p;
  }

  /** Transaction that opens the pool for a mint. Anyone can pay it. Legacy format, wallet-signable. */
  async createPoolTx(mint: PublicKey, payer: PublicKey): Promise<VersionedTransaction> {
    const tokenProgram = await this.tokenProgramOf(mint);
    const ix = await createPoolIx(this.program, mint, tokenProgram, payer);
    const { blockhash } = await this.connection.getLatestBlockhash('confirmed');
    const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: [ix] }).compileToLegacyMessage();
    return new VersionedTransaction(msg);
  }

  /**
   * The token account a wallet should deposit from: its associated account when that holds the most,
   * otherwise the largest other account for the mint (DEX routers often leave coins in an auxiliary account).
   */
  async tokenAccountFor(owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): Promise<{ address: PublicKey; amount: bigint }> {
    const assoc = ata(owner, mint, tokenProgram);
    let best: { address: PublicKey; amount: bigint } = { address: assoc, amount: 0n };
    try {
      const res = await this.connection.getParsedTokenAccountsByOwner(owner, { mint }, 'confirmed');
      for (const { pubkey, account } of res.value) {
        const amount = BigInt(account.data.parsed?.info?.tokenAmount?.amount ?? '0');
        if (amount > best.amount || (amount === best.amount && pubkey.equals(assoc))) best = { address: pubkey, amount };
      }
    } catch {
      /* fall back to the associated account */
    }
    return best;
  }

  async tokenProgramOf(mint: PublicKey): Promise<PublicKey> {
    if (mint.equals(SOL_MINT)) return SOL_MINT;
    const info = await this.connection.getAccountInfo(mint);
    if (!info) throw new Error(`mint ${mint.toBase58()} not found`);
    return info.owner;
  }

  // ---------- notes ----------
  private syncLocks = new Map<string, Promise<unknown>>();
  /** Pull new encrypted outputs for a pool, trial-decrypt, refresh spent flags. Serialized per pool. */
  async sync(mint: PublicKey): Promise<OwnedNote[]> {
    const key = mint.toBase58();
    const prev = this.syncLocks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.syncInner(mint));
    this.syncLocks.set(key, run);
    try { return await run; } finally { if (this.syncLocks.get(key) === run) this.syncLocks.delete(key); }
  }
  private async syncInner(mint: PublicKey): Promise<OwnedNote[]> {
    if (!this.keys) throw new Error('locked');
    const key = mint.toBase58();
    const mine = this.notes.get(key) ?? [];
    let start = this.scanned.get(key) ?? 0;
    for (;;) {
      const page = await this.relayer.utxos(key, start);
      for (const row of page.utxos) {
        const enc = Uint8Array.from(Buffer.from(row.encryptedOutput, 'base64'));
        const dec = tryDecryptNote(enc, this.keys.encPriv, this.keys.encPub);
        if (!dec || !dec.mint.equals(mint)) continue;
        const u = newUtxo({ amount: dec.amount, blinding: dec.blinding, pubkey: this.keys.utxoPubkey, privkey: this.keys.utxoPrivkey, mint, index: row.index });
        if (bytesToHex(hexToBytes(row.commitment)) !== bytesToHex(bigToBytes(commitment(u)))) continue; // not ours after all
        if (u.amount === 0n) continue;
        if (mine.some((m) => m.index === row.index)) continue; // already known
        const n = nullifier(u);
        mine.push({ ...u, index: row.index, spent: false, nullifierHex: bytesToHex(bigToBytes(n)), signature: row.signature });
      }
      start = page.nextIndex;
      if (page.utxos.length === 0) break;
    }
    this.scanned.set(key, start);
    // re-check notes we marked spent ourselves in the last 3 minutes: a dropped or failed relay must not hide funds
    const unspentCandidates = mine.filter((n) => !n.spent || (n.spentAt && Date.now() - n.spentAt < 180_000 && !this.reserved.has(n.nullifierHex)));
    if (unspentCandidates.length) {
      const hexes = unspentCandidates.map((n) => n.nullifierHex);
      const spent = this.spentChecker ? await this.spentChecker(hexes) : (await this.relayer.nullifiers(hexes)).spent;
      unspentCandidates.forEach((n, i) => { if (spent[i]) { n.spent = true; n.spentAt = undefined; n.held = false; this.holds.delete(n.nullifierHex); } else if (!n.spentAt || Date.now() - n.spentAt > 45_000) n.spent = false; });
    }
    // held notes: still check the chain (the delivery may have landed), then keep the rest out of the balance
    const heldNotes = mine.filter((n) => this.holds.has(n.nullifierHex) && !unspentCandidates.includes(n));
    if (heldNotes.length) {
      const hexes = heldNotes.map((n) => n.nullifierHex);
      const spent = this.spentChecker ? await this.spentChecker(hexes) : (await this.relayer.nullifiers(hexes)).spent;
      heldNotes.forEach((n, i) => { if (spent[i]) { n.spent = true; n.held = false; n.spentAt = undefined; this.holds.delete(n.nullifierHex); } });
    }
    this.notes.set(key, mine);
    this.applyHolds();
    return mine;
  }

  balance(mint: PublicKey): bigint {
    return (this.notes.get(mint.toBase58()) ?? []).filter((n) => !n.spent).reduce((s, n) => s + n.amount, 0n);
  }
  /** every note the keys own in a pool, spent or not */
  allNotes(mint: PublicKey): OwnedNote[] {
    return this.notes.get(mint.toBase58()) ?? [];
  }
  unspent(mint: PublicKey): OwnedNote[] {
    return (this.notes.get(mint.toBase58()) ?? []).filter((n) => !n.spent).sort((a, b) => (a.amount > b.amount ? -1 : 1));
  }

  // ---------- proof building ----------
  private async buildProof(args: {
    mint: PublicKey;
    inputs: Utxo[];
    outputs: [Utxo, Utxo];
    outputEncPubs: [Uint8Array, Uint8Array];
    /** leave the second ciphertext empty (a zero-value placeholder note nobody needs to read); saves 132 bytes */
    emptySecond?: boolean;
    extAmount: bigint;
    fee: bigint;
    recipient: PublicKey;
    feeRecipient: PublicKey;
  }): Promise<{ proof: OnchainProof; enc1: Uint8Array; enc2: Uint8Array; ext: ExtData }> {
    if (!this.keys) throw new Error('locked');
    const { mint } = args;
    const ins: Utxo[] = [...args.inputs];
    while (ins.length < 2) ins.push(newUtxo({ amount: 0n, pubkey: this.keys.utxoPubkey, privkey: this.keys.utxoPrivkey, mint, index: 0 }));
    if (ins.length > 2) throw new Error('at most 2 inputs');

    const paths = await Promise.all(
      ins.map(async (u) => (u.amount === 0n ? { pathElements: new Array(26).fill('0') as string[], pathIndices: 0 } : this.relayer.merklePath(mint.toBase58(), u.index))),
    );
    const { root } = await this.relayer.merkleRoot(mint.toBase58());

    const enc1 = encryptNote(args.outputs[0], args.outputEncPubs[0]);
    const enc2 = args.emptySecond ? new Uint8Array(0) : encryptNote(args.outputs[1], args.outputEncPubs[1]);
    const ext: ExtData = {
      recipient: args.recipient,
      extAmount: args.extAmount,
      encryptedOutput1: enc1,
      encryptedOutput2: enc2,
      fee: args.fee,
      feeRecipient: args.feeRecipient,
      mint,
    };
    const hash = extDataHash(ext);

    const input: CircuitInput = {
      root,
      publicAmount: publicAmountField(args.extAmount, args.fee, FIELD_SIZE_BIG),
      extDataHash: fieldHashToDecimal(hash, FIELD_SIZE_BIG),
      mintAddress: mintField(mint),
      inputNullifier: ins.map((u) => nullifier(u)),
      inAmount: ins.map((u) => u.amount.toString()),
      inPrivateKey: ins.map((u) => u.privkey!.toString()),
      inBlinding: ins.map((u) => u.blinding.toString()),
      inPathIndices: paths.map((p) => p.pathIndices),
      inPathElements: paths.map((p) => p.pathElements),
      outputCommitment: args.outputs.map((u) => commitment(u)),
      outAmount: args.outputs.map((u) => u.amount.toString()),
      outPubkey: args.outputs.map((u) => u.pubkey.toString()),
      outBlinding: args.outputs.map((u) => u.blinding.toString()),
    };
    const proof = await prove(input, this.artifacts);
    return { proof, enc1, enc2, ext };
  }

  /** Pick up to two unspent notes covering `needed`. Throws if the balance is fragmented. */
  private selectInputs(mint: PublicKey, needed: bigint): OwnedNote[] {
    const notes = this.unspent(mint);
    const total = notes.reduce((s, n) => s + n.amount, 0n);
    if (total < needed) throw new Error('amount plus fee exceeds your shielded balance');
    if (notes.length && notes[0].amount >= needed) return [notes[0]];
    if (notes.length >= 2 && notes[0].amount + notes[1].amount >= needed) return [notes[0], notes[1]];
    throw Object.assign(new Error('balance is split across several notes'), { fragmented: true });
  }

  /**
   * The most that one send / withdrawal can move right now, after the fee, from the two largest notes
   * (a proof spends at most two). `fragmented` = more value exists in smaller notes; send()/withdraw() merge
   * notes automatically when the amount needs them, one flat fee per merge.
   */
  async spendable(mint: PublicKey, kind: 'send' | 'withdraw'): Promise<{ max: bigint; fee: bigint; fragmented: boolean; notes: number }> {
    const notes = this.unspent(mint);
    const top = notes.slice(0, 2).reduce((s, n) => s + n.amount, 0n);
    const total = notes.reduce((s, n) => s + n.amount, 0n);
    let fee = kind === 'send' ? await this.sendFee(mint) : 0n;
    let max = top - fee;
    if (kind === 'withdraw') {
      // the withdrawal fee depends on the amount: iterate to a fixed point, then prove max + fee(max) fits
      for (let i = 0; i < 6 && max > 0n; i++) {
        fee = await this.withdrawFee(mint, max);
        max = top - fee;
      }
      for (let i = 0; i < 1000 && max > 0n; i++) {
        fee = await this.withdrawFee(mint, max);
        if (max + fee <= top) break;
        max -= 1n;
      }
    }
    if (max < 0n) max = 0n;
    return { max, fee, fragmented: total > top, notes: notes.length };
  }

  private selectLock: Promise<unknown> = Promise.resolve();
  /**
   * Select and reserve atomically, so two concurrent proofs never pick the same note. Merging (when the balance is
   * spread over more than two notes) happens OUTSIDE the lock, because it sends a transaction that itself needs it.
   */
  private async selectAndReserve(mint: PublicKey, needed: bigint, onProgress?: ProgressCb): Promise<OwnedNote[]> {
    for (let round = 0; round < 6; round++) {
      const run = this.selectLock.catch(() => undefined).then(async () => { await this.sync(mint); const ins = this.selectInputs(mint, needed); this.reserve(ins); return ins; });
      this.selectLock = run;
      try {
        return await run;
      } catch (e) {
        if (!(e as { fragmented?: boolean }).fragmented) throw e;
        // Before spending a single merge fee, make sure merging can actually reach the amount.
        const plan = this.mergePlan(this.unspent(mint).map((n) => n.amount), await this.sendFee(mint), needed);
        if (!plan.feasible) throw Object.assign(new Error('amount plus fee exceeds what one send can gather from your notes (each merge costs one flat fee); try a smaller amount'), { max: plan.max });
        onProgress?.({ step: 'merging notes', detail: `your balance is in ${this.unspent(mint).length} notes; merging two (one flat fee)` });
        await this.consolidate(mint);
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    throw new Error('could not gather enough notes; try a smaller amount');
  }
  /**
   * Simulate merging the two largest notes (each merge costs `fee`) until two notes cover `needed`.
   * `max` is the most the two largest notes could ever hold along the way (before the send fee).
   */
  private mergePlan(amounts: bigint[], fee: bigint, needed: bigint): { feasible: boolean; merges: number; max: bigint } {
    const a = [...amounts].sort((x, y) => (x > y ? -1 : x < y ? 1 : 0));
    let max = 0n;
    for (let merges = 0; merges < 6; merges++) {
      const top = (a[0] ?? 0n) + (a[1] ?? 0n);
      if (top > max) max = top;
      if (top >= needed) return { feasible: true, merges, max };
      if (a.length <= 2) break;
      const merged = a[0] + a[1] - fee;
      if (merged <= 0n) break;
      a.splice(0, 2); a.push(merged); a.sort((x, y) => (x > y ? -1 : x < y ? 1 : 0));
    }
    return { feasible: false, merges: 0, max };
  }
  // ---------- token transfer fees (Token-2022) ----------
  /** The mint's own transfer fee on `amount` (0 for SPL and fee-less mints). Cached for a minute. */
  async tokenTransferFee(mint: PublicKey, amount: bigint): Promise<bigint> {
    if (mint.equals(SOL_MINT) || amount <= 0n) return 0n;
    const key = mint.toBase58();
    let entry = this.transferFees.get(key);
    if (!entry || Date.now() - entry.at > 60_000) {
      const info = await this.connection.getAccountInfo(mint);
      if (!info) throw new Error(`mint ${key} not found`);
      let cfg: TransferFeeConfig | null = null;
      if (info.owner.equals(TOKEN_2022_PROGRAM_ID)) cfg = getTransferFeeConfig(unpackMint(mint, info, TOKEN_2022_PROGRAM_ID));
      const epoch = cfg ? BigInt((await this.connection.getEpochInfo()).epoch) : 0n;
      entry = { at: Date.now(), cfg, epoch };
      this.transferFees.set(key, entry);
    }
    return entry.cfg ? calculateEpochFee(entry.cfg, entry.epoch, amount) : 0n;
  }
  async transferFeeBps(mint: PublicKey): Promise<number> {
    await this.tokenTransferFee(mint, 1n);
    const e = this.transferFees.get(mint.toBase58());
    if (!e?.cfg) return 0;
    const f = e.epoch >= BigInt(e.cfg.newerTransferFee.epoch) ? e.cfg.newerTransferFee : e.cfg.olderTransferFee;
    return f.transferFeeBasisPoints;
  }

  // ---------- fees ----------
  /** Protocol fee taken out of a deposit: the note you receive is amount minus this. */
  async depositFee(amount: bigint): Promise<bigint> {
    const cfg = await this.config();
    return (amount * BigInt(cfg.depositFeeBps ?? 0)) / 10000n;
  }
  /**
   * What happens to `amount` (raw units) taken from the wallet: the mint's own transfer fee comes off first
   * (Token-2022), then the protocol fee; `credited` is the shielded note you end up with.
   * Entering your full balance therefore always works: nothing is grossed up.
   */
  async depositPreview(mint: PublicKey, amount: bigint): Promise<{ tokenFee: bigint; net: bigint; protocolFee: bigint; credited: bigint }> {
    const tokenFee = await this.tokenTransferFee(mint, amount);
    let net = amount - tokenFee;
    // the program re-derives the gross from `net`; make sure that gross never exceeds what the wallet sends
    const e = this.transferFees.get(mint.toBase58());
    if (e?.cfg && net > 0n) {
      const f = e.epoch >= BigInt(e.cfg.newerTransferFee.epoch) ? e.cfg.newerTransferFee : e.cfg.olderTransferFee;
      const bps = BigInt(f.transferFeeBasisPoints);
      const maxFee = f.maximumFee;
      const preFee = (n: bigint) => {
        if (bps === 0n) return n;
        const raw = (n * 10000n + (10000n - bps) - 1n) / (10000n - bps);
        return raw - n >= maxFee ? n + maxFee : raw;
      };
      while (net > 0n && preFee(net) > amount) net -= 1n;
    }
    const protocolFee = await this.depositFee(net);
    return { tokenFee, net, protocolFee, credited: net - protocolFee };
  }
  async withdrawFee(mint: PublicKey, amount: bigint): Promise<bigint> {
    const cfg = await this.config();
    const pool = await this.requirePool(mint);
    if (pool.priced === false) throw new Error(`${pool.symbol} has no market price yet, so the relayer cannot cover gas for it`);
    let fee = (amount * BigInt(cfg.withdrawFeeBps)) / 10000n;
    if (mint.equals(SOL_MINT)) fee += BigInt(cfg.solFlatLamports);
    const floor = BigInt(pool.withdrawMinFee ?? pool.minFee);
    if (fee < floor) fee = floor;
    return fee;
  }
  /** What the recipient wallet ends up with after the protocol fee and the mint's own transfer fee. */
  async withdrawPreview(mint: PublicKey, amount: bigint): Promise<{ protocolFee: bigint; tokenFee: bigint; received: bigint }> {
    const protocolFee = await this.withdrawFee(mint, amount);
    const tokenFee = await this.tokenTransferFee(mint, amount);
    return { protocolFee, tokenFee, received: amount - tokenFee };
  }
  /**
   * Flat relayer fee for a private send. It is the same for everyone in the pool at a given time and does not
   * depend on the amount, so the on-chain fee transfer reveals nothing about what was sent.
   */
  async sendFee(mint: PublicKey, _amount?: bigint): Promise<bigint> {
    const pool = await this.requirePool(mint);
    if (pool.priced === false) throw new Error(`${pool.symbol} has no market price yet, so the relayer cannot cover gas for it`);
    return BigInt(pool.sendFee ?? pool.minFee);
  }

  // ---------- operations ----------
  /** Largest wallet-signed transaction Solana accepts in the legacy / v0 format. */
  static readonly MAX_V0_BYTES = 1232;

  /**
   * Instructions for a deposit. `walletAmount` is what leaves the wallet; for a Token-2022 mint with a transfer fee
   * the vault receives amount minus that fee and that net figure is what the proof commits to (so shielding a full
   * balance works). The source is whichever token account holds the coins, which also stands in as the
   * recipient account (a deposit never pays anyone out), keeping the transaction one key smaller.
   */
  private async depositInstructions(mint: PublicKey, walletAmount: bigint, signer: PublicKey, onProgress?: ProgressCb, opts: { signerTokenAccount?: PublicKey; partner?: PartnerFee } = {}): Promise<{ ixs: TransactionInstruction[]; alt: string | null }> {
    if (!this.keys) throw new Error('locked');
    const cfg = await this.config();
    const pool = await this.requirePool(mint);
    const feeRecipient = new PublicKey(cfg.feeRecipient);
    const isSol = mint.equals(SOL_MINT);
    const tokenProgram = isSol ? SOL_MINT : new PublicKey(pool.tokenProgram);
    const source = isSol ? signer : opts.signerTokenAccount ?? (await this.tokenAccountFor(signer, mint, tokenProgram)).address;
    onProgress?.({ step: 'proving', detail: 'generating zero-knowledge proof' });
    const preview = await this.depositPreview(mint, walletAmount);
    const amount = preview.net;
    const depositFee = preview.protocolFee;
    if (amount <= depositFee) throw new Error('amount too small to cover the fee');
    const out = newUtxo({ amount: amount - depositFee, pubkey: this.keys.utxoPubkey, privkey: this.keys.utxoPrivkey, mint });
    const change = newUtxo({ amount: 0n, pubkey: this.keys.utxoPubkey, privkey: this.keys.utxoPrivkey, mint });
    // the program hashes the TOKEN ACCOUNTS (not the wallets) for SPL pools
    const { proof, enc1, enc2 } = await this.buildProof({
      mint,
      inputs: [],
      outputs: [out, change],
      outputEncPubs: [this.keys.encPub, this.keys.encPub],
      extAmount: amount,
      fee: depositFee,
      recipient: source,
      feeRecipient: isSol ? feeRecipient : ata(feeRecipient, mint, tokenProgram),
      emptySecond: true,
    });
    onProgress?.({ step: 'building', detail: 'assembling transaction' });
    // Keep wallet-signed deposits small: wallets such as Phantom append their own guard instructions
    // (Lighthouse) before sending and warn when the transaction leaves them no room under 1,232 bytes.
    const ixs: TransactionInstruction[] = [computeBudgetIx()];
    if (isSol) {
      ixs.push(await transactSolIx(this.program, { proof, extAmount: amount, fee: depositFee, encryptedOutput1: enc1, encryptedOutput2: enc2, signer, recipient: signer, feeRecipient }));
    } else {
      const vault = vaultAta(mint, tokenProgram, this.program.programId);
      const remainingAccounts = await hookAccounts(this.connection, mint, tokenProgram, source, vault, signer, amount);
      ixs.push(
        await transactSplIx(this.program, {
          proof,
          extAmount: amount,
          fee: depositFee,
          encryptedOutput1: enc1,
          encryptedOutput2: enc2,
          signer,
          recipient: signer,
          recipientTokenAccount: source,
          feeRecipient,
          mint,
          tokenProgram,
          signerTokenAccount: source,
          remainingAccounts,
        }),
      );
    }
    if (opts.partner && opts.partner.bps > 0) {
      if (opts.partner.bps > 1000) throw new Error('partner fee above 10% is not allowed');
      const cut = partnerFeeAmount(walletAmount, opts.partner);
      if (cut > 0n) {
        if (isSol) ixs.push(SystemProgram.transfer({ fromPubkey: signer, toPubkey: opts.partner.address, lamports: cut }));
        else {
          const decimals = (await this.tokenDecimals(mint)) ?? 0;
          ixs.push(createTransferCheckedInstruction(source, mint, ata(opts.partner.address, mint, tokenProgram), signer, cut, decimals, [], tokenProgram));
        }
      }
    }
    return { ixs, alt: pool.alt };
  }

  private decimalsCache = new Map<string, number>();
  async tokenDecimals(mint: PublicKey): Promise<number | null> {
    const k = mint.toBase58();
    if (this.decimalsCache.has(k)) return this.decimalsCache.get(k)!;
    const p = await this.pool(mint);
    if (p) { this.decimalsCache.set(k, p.decimals); return p.decimals; }
    return null;
  }

  private async loadAlt(alt: string | null): Promise<AddressLookupTableAccount[]> {
    if (!alt) return [];
    // a freshly extended lookup table becomes usable one slot later; retry briefly instead of failing
    for (let i = 0; i < 6; i++) {
      const res = await this.connection.getAddressLookupTable(new PublicKey(alt));
      if (res.value && res.value.state.addresses.length > 0) return [res.value];
      await new Promise((r) => setTimeout(r, 1500));
    }
    return [];
  }

  /**
   * Deposit as a v0 transaction (lookup table) for the wallet to sign and send. Wallet pays gas.
   * Throws before asking the wallet when the result would not fit the 1,232-byte limit.
   */
  async buildDepositTx(mint: PublicKey, walletAmount: bigint, signer: PublicKey, onProgress?: ProgressCb, opts: { signerTokenAccount?: PublicKey; partner?: PartnerFee } = {}): Promise<VersionedTransaction> {
    const { ixs, alt } = await this.depositInstructions(mint, walletAmount, signer, onProgress, opts);
    const tables = await this.loadAlt(alt);
    const { blockhash } = await this.connection.getLatestBlockhash('confirmed');
    const msg = new TransactionMessage({ payerKey: signer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(tables);
    const tx = new VersionedTransaction(msg);
    const size = tx.serialize().length;
    if (size > ShieldPool.MAX_V0_BYTES) {
      throw new Error(`this deposit needs ${size} bytes, above the ${ShieldPool.MAX_V0_BYTES}-byte limit wallets can sign today (${tables.length ? 'lookup table in use' : 'lookup table unavailable'}). A wallet that signs transaction v1 lifts the limit to 4,096 bytes.`);
    }
    return tx;
  }

  /**
   * Deposit as wire bytes for a wallet-standard `signAndSendTransaction`. `version: 1` builds the 4,096-byte
   * format (no lookup table needed) for wallets that advertise it; 0 builds the v0 form and checks the size first.
   */
  async buildDepositBytes(mint: PublicKey, walletAmount: bigint, signer: PublicKey, onProgress?: ProgressCb, opts: { version?: 0 | 1; signerTokenAccount?: PublicKey; partner?: PartnerFee } = {}): Promise<{ bytes: Uint8Array; version: 0 | 1; size: number }> {
    if ((opts.version ?? 0) === 0) {
      const tx = await this.buildDepositTx(mint, walletAmount, signer, onProgress, opts);
      const bytes = tx.serialize();
      return { bytes, version: 0, size: bytes.length };
    }
    const { ixs } = await this.depositInstructions(mint, walletAmount, signer, onProgress, opts);
    const { value: bh } = await createSolanaRpc(this.connection.rpcEndpoint).getLatestBlockhash({ commitment: 'confirmed' }).send();
    const toKit = (ix: TransactionInstruction): Instruction => ({
      programAddress: kitAddress(ix.programId.toBase58()),
      accounts: ix.keys.map((k) => ({
        address: kitAddress(k.pubkey.toBase58()),
        role: k.isSigner ? (k.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : k.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY,
      })),
      data: new Uint8Array(ix.data),
    });
    const msg = pipe(
      createTransactionMessage({ version: 1 }),
      (m) => setTransactionMessageFeePayer(kitAddress(signer.toBase58()), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
      (m) => appendTransactionMessageInstructions(ixs.slice(1).map(toKit), m), // compute limit lives in the v1 header
      (m) => setTransactionMessageComputeUnitLimit(1_400_000, m),
      (m) => setTransactionMessageLoadedAccountsDataSizeLimit(16_000_000, m),
    );
    const bytes = new Uint8Array(getTransactionEncoder().encode(compileTransaction(msg)));
    return { bytes, version: 1, size: bytes.length };
  }

  /** Withdraw to any wallet. The relayer pays gas and pre-creates the token account. */
  async withdraw(mint: PublicKey, amount: bigint, recipient: PublicKey, onProgress?: ProgressCb): Promise<string> {
    if (!this.keys) throw new Error('locked');
    const cfg = await this.config();
    const fee = await this.withdrawFee(mint, amount);
    const inputs = await this.selectAndReserve(mint, amount + fee, onProgress);
    try {
    const inSum = inputs.reduce((s, n) => s + n.amount, 0n);
    const change = newUtxo({ amount: inSum - amount - fee, pubkey: this.keys.utxoPubkey, privkey: this.keys.utxoPrivkey, mint });
    const dummy = newUtxo({ amount: 0n, pubkey: this.keys.utxoPubkey, privkey: this.keys.utxoPrivkey, mint });
    onProgress?.({ step: 'proving', detail: 'generating zero-knowledge proof' });
    const { proof, enc1, enc2 } = await this.buildProof({
      mint,
      inputs,
      outputs: [change, dummy],
      outputEncPubs: [this.keys.encPub, this.keys.encPub],
      extAmount: -amount,
      fee,
      recipient: mint.equals(SOL_MINT) ? recipient : ata(recipient, mint, new PublicKey((await this.requirePool(mint)).tokenProgram)),
      feeRecipient: mint.equals(SOL_MINT) ? new PublicKey(cfg.feeRecipient) : ata(new PublicKey(cfg.feeRecipient), mint, new PublicKey((await this.requirePool(mint)).tokenProgram)),
    });
    onProgress?.({ step: 'relaying', detail: 'relayer is submitting' });
    const signature = await this.relayOrRecover({
      kind: 'withdraw',
      mint: mint.toBase58(),
      proof,
      extAmount: (-amount).toString(),
      fee: fee.toString(),
      recipient: recipient.toBase58(),
      encryptedOutput1: Buffer.from(enc1).toString('base64'),
      encryptedOutput2: Buffer.from(enc2).toString('base64'),
    });
    await this.assertLanded(signature);
    this.release(inputs, true);
    onProgress?.({ step: 'confirmed', signature });
    return signature;
    } catch (e) { this.release(inputs, false); throw e; }
  }

  /** In-pool payment to a shielded address. Amount, sender and receiver stay hidden. */
  async send(mint: PublicKey, amount: bigint, toShielded: string, onProgress?: ProgressCb): Promise<string> {
    if (!this.keys) throw new Error('locked');
    const cfg = await this.config();
    const to = parseShieldedAddress(toShielded);
    const fee = await this.sendFee(mint, amount);
    const inputs = await this.selectAndReserve(mint, amount + fee, onProgress);
    try {
    const inSum = inputs.reduce((s, n) => s + n.amount, 0n);
    const pay = newUtxo({ amount, pubkey: to.utxoPubkey, mint });
    const change = newUtxo({ amount: inSum - amount - fee, pubkey: this.keys.utxoPubkey, privkey: this.keys.utxoPrivkey, mint });
    const pool = await this.requirePool(mint);
    const feeRecipient = mint.equals(SOL_MINT) ? new PublicKey(cfg.feeRecipient) : ata(new PublicKey(cfg.feeRecipient), mint, new PublicKey(pool.tokenProgram));
    onProgress?.({ step: 'proving', detail: 'generating zero-knowledge proof' });
    const { proof, enc1, enc2 } = await this.buildProof({
      mint,
      inputs,
      outputs: [pay, change],
      outputEncPubs: [to.encPub, this.keys.encPub],
      extAmount: 0n,
      fee,
      // recipient is unused for in-pool payments; the program still needs a valid token account for SPL
      recipient: mint.equals(SOL_MINT) ? new PublicKey(cfg.relayer) : ata(new PublicKey(cfg.feeRecipient), mint, new PublicKey(pool.tokenProgram)),
      feeRecipient,
    });
    onProgress?.({ step: 'relaying', detail: 'relayer is submitting' });
    const signature = await this.relayOrRecover({
      kind: 'send',
      mint: mint.toBase58(),
      proof,
      extAmount: '0',
      fee: fee.toString(),
      recipient: mint.equals(SOL_MINT) ? cfg.relayer : cfg.feeRecipient,
      encryptedOutput1: Buffer.from(enc1).toString('base64'),
      encryptedOutput2: Buffer.from(enc2).toString('base64'),
    });
    await this.assertLanded(signature);
    this.release(inputs, true);
    onProgress?.({ step: 'confirmed', signature });
    return signature;
    } catch (e) { this.release(inputs, false); throw e; }
  }

  /** A private payment proven ahead of time; submit it with submitPrepared(). Inputs are reserved until then. */
  async prepareSend(mint: PublicKey, amount: bigint, toShielded: string, onProgress?: ProgressCb): Promise<PreparedSend> {
    if (!this.keys) throw new Error('locked');
    const cfg = await this.config();
    const to = parseShieldedAddress(toShielded);
    const fee = await this.sendFee(mint, amount);
    const inputs = await this.selectAndReserve(mint, amount + fee, onProgress); // atomic: nobody else can pick these notes
    let built: Awaited<ReturnType<ShieldPool['buildProof']>>;
    try {
      const inSum = inputs.reduce((s, n) => s + n.amount, 0n);
      const pay = newUtxo({ amount, pubkey: to.utxoPubkey, mint });
      const change = newUtxo({ amount: inSum - amount - fee, pubkey: this.keys.utxoPubkey, privkey: this.keys.utxoPrivkey, mint });
      const pool = await this.requirePool(mint);
      const feeRecipient = mint.equals(SOL_MINT) ? new PublicKey(cfg.feeRecipient) : ata(new PublicKey(cfg.feeRecipient), mint, new PublicKey(pool.tokenProgram));
      onProgress?.({ step: 'proving', detail: 'generating zero-knowledge proof' });
      built = await this.buildProof({
        mint, inputs, outputs: [pay, change], outputEncPubs: [to.encPub, this.keys.encPub], extAmount: 0n, fee,
        recipient: mint.equals(SOL_MINT) ? new PublicKey(cfg.relayer) : ata(new PublicKey(cfg.feeRecipient), mint, new PublicKey(pool.tokenProgram)),
        feeRecipient,
      });
    } catch (e) { this.release(inputs, false); throw e; }
    const { proof, enc1, enc2 } = built;
    return {
      mint, amount, fee, inputs, createdAt: Date.now(),
      request: { kind: 'send', mint: mint.toBase58(), proof, extAmount: '0', fee: fee.toString(), recipient: mint.equals(SOL_MINT) ? cfg.relayer : cfg.feeRecipient, encryptedOutput1: Buffer.from(enc1).toString('base64'), encryptedOutput2: Buffer.from(enc2).toString('base64') },
    };
  }
  /**
   * The largest withdrawal a note (or balance) of `value` can pay for: amount + fee(amount) <= value.
   * Used to size the delivery of a "send privately" before the deposit exists.
   */
  async maxWithdrawFrom(mint: PublicKey, value: bigint): Promise<{ amount: bigint; fee: bigint }> {
    let fee = 0n;
    let max = value;
    for (let i = 0; i < 6 && max > 0n; i++) { fee = await this.withdrawFee(mint, max); max = value - fee; }
    for (let i = 0; i < 1000 && max > 0n; i++) { fee = await this.withdrawFee(mint, max); if (max + fee <= value) break; max -= 1n; }
    return { amount: max > 0n ? max : 0n, fee };
  }

  /** A withdrawal proven now; submit it with submitPrepared() or hand it to the relayer with scheduleWithdraw(). */
  async prepareWithdraw(mint: PublicKey, amount: bigint, recipient: PublicKey, onProgress?: ProgressCb): Promise<PreparedSend> {
    if (!this.keys) throw new Error('locked');
    const cfg = await this.config();
    const fee = await this.withdrawFee(mint, amount);
    const inputs = await this.selectAndReserve(mint, amount + fee, onProgress);
    try {
      const inSum = inputs.reduce((s, n) => s + n.amount, 0n);
      const change = newUtxo({ amount: inSum - amount - fee, pubkey: this.keys.utxoPubkey, privkey: this.keys.utxoPrivkey, mint });
      const dummy = newUtxo({ amount: 0n, pubkey: this.keys.utxoPubkey, privkey: this.keys.utxoPrivkey, mint });
      const isSol = mint.equals(SOL_MINT);
      const tokenProgram = isSol ? SOL_MINT : new PublicKey((await this.requirePool(mint)).tokenProgram);
      onProgress?.({ step: 'proving', detail: 'generating zero-knowledge proof' });
      const { proof, enc1, enc2 } = await this.buildProof({
        mint, inputs, outputs: [change, dummy], outputEncPubs: [this.keys.encPub, this.keys.encPub], extAmount: -amount, fee,
        recipient: isSol ? recipient : ata(recipient, mint, tokenProgram),
        feeRecipient: isSol ? new PublicKey(cfg.feeRecipient) : ata(new PublicKey(cfg.feeRecipient), mint, tokenProgram),
      });
      return {
        mint, amount, fee, inputs, createdAt: Date.now(),
        request: { kind: 'withdraw', mint: mint.toBase58(), proof, extAmount: (-amount).toString(), fee: fee.toString(), recipient: recipient.toBase58(), encryptedOutput1: Buffer.from(enc1).toString('base64'), encryptedOutput2: Buffer.from(enc2).toString('base64') },
      };
    } catch (e) { this.release(inputs, false); throw e; }
  }

  /**
   * Hand a prepared withdrawal to the relayer for delivery at a random time inside the speed's window.
   * The relayer simulates it first, so a bad proof fails here. The inputs stay held (out of the balance) until then.
   */
  async scheduleWithdraw(p: PreparedSend, speed: import('./relayerApi.js').DeliverySpeed): Promise<{ delivery: import('./relayerApi.js').ScheduledDelivery; nullifiers: string[] }> {
    try {
      const delivery = await this.relayer.schedule(p.request, speed);
      const nullifiers = p.inputs.map((n) => n.nullifierHex);
      for (const n of p.inputs) this.reserved.delete(n.nullifierHex);
      this.hold(nullifiers, delivery.notBefore + 6 * 3600_000);
      return { delivery, nullifiers };
    } catch (e) {
      this.release(p.inputs, false);
      throw e;
    }
  }

  async submitPrepared(p: PreparedSend, onProgress?: ProgressCb): Promise<string> {
    onProgress?.({ step: 'relaying', detail: 'relayer is submitting' });
    try {
      const signature = await this.relayOrRecover(p.request);
      await this.assertLanded(signature);
      this.release(p.inputs, true);
      onProgress?.({ step: 'confirmed', signature });
      return signature;
    } catch (e) {
      this.release(p.inputs, false);
      throw e;
    }
  }
  /** Drop a prepared payment without sending it (releases its inputs). */
  cancelPrepared(p: PreparedSend): void { this.release(p.inputs, false); }
  /** The relayer confirms before answering; still verify the transaction did not fail on chain. */
  /**
   * Submit through the relayer. A transient HTTP/network failure (edge 502/503/504, dropped connection) does not mean the
   * transaction did not land: the relayer may have signed and sent it already. In that case we watch the first input's
   * nullifier PDA; once it exists the transaction succeeded and its signature is recovered from the PDA's history.
   * Only if the nullifier stays unspent is the request retried once (a duplicate would just fail on chain).
   */
  private async relayOrRecover(request: import('./relayerApi.js').RelayRequest): Promise<string> {
    const pda = nullifierAccounts(request.proof).nullifier0;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return (await this.relayer.relay(request)).signature;
      } catch (e) {
        lastErr = e;
        const msg = String((e as Error).message ?? e);
        const transient = /\b50[234]\b|upstream|fetch failed|network|timed? ?out|ECONNRESET|socket/i.test(msg);
        if (!transient) throw e;
        const sig = await this.recoverLanded(pda, attempt === 0 ? 25_000 : 12_000);
        if (sig) return sig;
      }
    }
    throw lastErr;
  }
  private async recoverLanded(pda: PublicKey, timeoutMs: number): Promise<string | null> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const info = await this.connection.getAccountInfo(pda, 'confirmed').catch(() => null);
      if (info) {
        for (let i = 0; i < 10; i++) {
          const sigs = await this.connection.getSignaturesForAddress(pda, { limit: 1 }, 'confirmed').catch(() => []);
          if (sigs[0]?.signature) return sigs[0].signature;
          await new Promise((r) => setTimeout(r, 500));
        }
        return null;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    return null;
  }

  private async assertLanded(signature: string): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const st = (await this.connection.getSignatureStatuses([signature])).value[0];
      if (st?.err) throw new Error('transaction failed on chain: ' + JSON.stringify(st.err));
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  /**
   * Deposit into someone else's shielded balance: the first note goes to `toShielded`, the optional second note
   * (surplus) to our own keys. Used by services that deliver tokens privately. The signer pays and signs.
   */
  /** Smallest wallet amount whose credited deposit (after token and protocol fees) is at least `credited`. */
  async grossForCredited(mint: PublicKey, credited: bigint): Promise<bigint> {
    let guess = credited;
    for (let i = 0; i < 8; i++) {
      const p = await this.depositPreview(mint, guess);
      if (p.credited >= credited) { // tighten down while it still fits
        let lo = credited, hi = guess;
        while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if ((await this.depositPreview(mint, mid)).credited >= credited) hi = mid; else lo = mid; }
        return hi;
      }
      guess = (guess * (credited + 1n)) / (p.credited > 0n ? p.credited : 1n) + 1n;
    }
    throw new Error('could not size the deposit');
  }

  /** Proof + instructions for a deposit into someone else's balance; compile later with a fresh blockhash. */
  async buildDepositIxsFor(mint: PublicKey, walletAmount: bigint, signer: PublicKey, toShielded: string, toAmount: bigint, opts: { signerTokenAccount?: PublicKey } = {}): Promise<{ ixs: TransactionInstruction[]; alt: string | null; walletAmount: bigint }> {
    if (!this.keys) throw new Error('locked');
    const cfg = await this.config();
    const pool = await this.requirePool(mint);
    const feeRecipient = new PublicKey(cfg.feeRecipient);
    const isSol = mint.equals(SOL_MINT);
    const tokenProgram = isSol ? SOL_MINT : new PublicKey(pool.tokenProgram);
    const source = isSol ? signer : opts.signerTokenAccount ?? (await this.tokenAccountFor(signer, mint, tokenProgram)).address;
    const preview = await this.depositPreview(mint, walletAmount);
    const amount = preview.net; const depositFee = preview.protocolFee;
    const credited = amount - depositFee;
    if (toAmount > credited) throw new Error('recipient amount exceeds the credited deposit');
    const to = parseShieldedAddress(toShielded);
    const out = newUtxo({ amount: toAmount, pubkey: to.utxoPubkey, mint });
    const surplus = newUtxo({ amount: credited - toAmount, pubkey: this.keys.utxoPubkey, privkey: this.keys.utxoPrivkey, mint });
    const { proof, enc1, enc2 } = await this.buildProof({
      mint, inputs: [], outputs: [out, surplus], outputEncPubs: [to.encPub, this.keys.encPub], extAmount: amount, fee: depositFee,
      recipient: source, feeRecipient: isSol ? feeRecipient : ata(feeRecipient, mint, tokenProgram), emptySecond: credited - toAmount === 0n,
    });
    const ixs: TransactionInstruction[] = [computeBudgetIx()];
    if (isSol) ixs.push(await transactSolIx(this.program, { proof, extAmount: amount, fee: depositFee, encryptedOutput1: enc1, encryptedOutput2: enc2, signer, recipient: signer, feeRecipient }));
    else {
      const vault = vaultAta(mint, tokenProgram, this.program.programId);
      const remainingAccounts = await hookAccounts(this.connection, mint, tokenProgram, source, vault, signer, amount);
      ixs.push(await transactSplIx(this.program, { proof, extAmount: amount, fee: depositFee, encryptedOutput1: enc1, encryptedOutput2: enc2, signer, recipient: signer, recipientTokenAccount: source, feeRecipient, mint, tokenProgram, signerTokenAccount: source, remainingAccounts }));
    }
    return { ixs, alt: pool.alt, walletAmount };
  }
  async compileDeposit(built: { ixs: TransactionInstruction[]; alt: string | null }, signer: PublicKey): Promise<VersionedTransaction> {
    const tables = await this.loadAlt(built.alt);
    const { blockhash } = await this.connection.getLatestBlockhash('confirmed');
    return new VersionedTransaction(new TransactionMessage({ payerKey: signer, recentBlockhash: blockhash, instructions: built.ixs }).compileToV0Message(tables));
  }
  async buildDepositTxFor(mint: PublicKey, walletAmount: bigint, signer: PublicKey, toShielded: string, toAmount: bigint, opts: { signerTokenAccount?: PublicKey } = {}): Promise<VersionedTransaction> {
    return this.compileDeposit(await this.buildDepositIxsFor(mint, walletAmount, signer, toShielded, toAmount, opts), signer);
  }

  /** Merge the two largest notes into one (a send to self). */
  async consolidate(mint: PublicKey, onProgress?: ProgressCb): Promise<string> {
    const notes = this.unspent(mint);
    if (notes.length < 2) throw new Error('nothing to consolidate');
    const sum = notes[0].amount + notes[1].amount;
    const fee = await this.sendFee(mint, sum);
    return this.send(mint, sum - fee, this.shieldedAddress(), onProgress);
  }

  nullifierPdas(proof: OnchainProof) {
    return nullifierAccounts(proof, this.program.programId);
  }
}

function bigToBytes(x: string | bigint): Uint8Array {
  const n = BigInt(x);
  const out = new Uint8Array(32);
  let v = n;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export { TOKEN_2022_PROGRAM_ID };

/**
 * One-call setup with the hosted relayer and circuit files. Pass your own RPC URL (a public one is rate limited).
 * `partner` is optional: your fee on shields, on top of the protocol fee.
 */
export async function createZpool(opts: { rpcUrl: string; relayerUrl?: string; artifacts?: Artifacts; partner?: PartnerFee }): Promise<ShieldPool & { partner?: PartnerFee }> {
  const pool = await ShieldPool.init({ connection: new Connection(opts.rpcUrl, 'confirmed'), relayerUrl: opts.relayerUrl ?? DEFAULT_RELAYER_URL, artifacts: opts.artifacts ?? DEFAULT_ARTIFACTS });
  return Object.assign(pool, { partner: opts.partner });
}
