// Wire shim for agent-fun/replay/v2 (pump.fun 6h paper sprint, Dec 15).
//
// Reads hello / batch / done JSON lines from stdin, keeps the account,
// positions, curve reserves and in-flight orders up to date, asks the
// strategy for orders on each batch, and answers with exactly one reply
// line per batch echoing its seq. Nothing here reads the clock, the
// network or a random source, so two graded runs emit identical logs.

import { createBot, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createBot(DEFAULT_PARAMS);

type Reserves = {
  mint: string;
  created_slot: number | null;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  reserves_slot: number;
  trades: number;
  complete: boolean;
};

class Book {
  hello: any;
  seq = -1;
  slot = -1;
  cash: bigint;
  positions = new Map<string, { token_amount: bigint; cost_lamports: bigint }>();
  curves = new Map<string, Reserves>();
  pending = new Map<string, { order: any; seq: number; decided_slot: number }>();
  private seenIds = new Set<string>();
  private counter = 1;

  constructor(hello: any) {
    this.hello = hello;
    this.cash = BigInt(hello.capital.lamports);
  }

  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) +
      BigInt(this.hello.fees.priority_fee_lamports);
  }

  // The harness caps one batch's buys on a coin at 1% of its real reserve.
  maxBuyLamports(mint: string): bigint {
    const c = this.curves.get(mint);
    if (!c || c.complete) return 0n;
    return c.real_quote_reserves *
      BigInt(this.hello.caps.max_order_bps_of_real_reserve) / 10000n;
  }

  committedPositionCount(): number {
    const mints = new Set(this.positions.keys());
    for (const p of this.pending.values()) {
      if (p.order.side === 'buy') mints.add(p.order.mint);
    }
    return mints.size;
  }

  freeCashLamports(): bigint {
    let free = this.cash;
    const fee = this.txFeeLamports();
    for (const p of this.pending.values()) {
      free -= fee;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports);
    }
    return free;
  }

  private curveFor(mint: string, created: number | null, slot: number): Reserves {
    let c = this.curves.get(mint);
    if (!c) {
      c = {
        mint, created_slot: created,
        virtual_token_reserves: 0n, virtual_quote_reserves: 0n,
        real_token_reserves: 0n, real_quote_reserves: 0n,
        reserves_slot: slot, trades: 0, complete: false,
      };
      this.curves.set(mint, c);
    }
    return c;
  }

  private storeReserves(c: Reserves, src: any, slot: number) {
    c.virtual_token_reserves = BigInt(src.virtual_token_reserves);
    c.virtual_quote_reserves = BigInt(src.virtual_quote_reserves);
    c.real_token_reserves = BigInt(src.real_token_reserves);
    c.real_quote_reserves = BigInt(src.real_quote_reserves ?? '0');
    c.reserves_slot = slot;
  }

  applyBatch(batch: any) {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.cash = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) {
        this.positions.set(p.mint, {
          token_amount: tokens,
          cost_lamports: BigInt(p.cost_lamports),
        });
      }
    }
    for (const m of batch.marks) {
      const known = this.curves.get(m.mint);
      if (known && m.slot < known.reserves_slot) continue;
      this.storeReserves(this.curveFor(m.mint, null, m.slot), m, m.slot);
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = this.curveFor(e.mint, e.slot, e.slot);
        c.created_slot = e.slot;
        this.storeReserves(c, e, e.slot);
        c.real_quote_reserves = 0n;
      } else if (e.event === 'TradeEvent') {
        const c = this.curveFor(e.mint, null, e.slot);
        this.storeReserves(c, e, e.slot);
        c.trades += 1;
      } else {
        this.curveFor(e.mint, null, e.slot).complete = true;
      }
    }
  }

  private freshId(): string {
    let id = `o${this.counter++}`;
    while (this.seenIds.has(id)) id = `o${this.counter++}`;
    return id;
  }

  encodeOrders(wanted: any): any[] {
    if (!wanted) return [];
    const cap = this.hello.caps.max_orders_per_batch;
    const wire: any[] = [];
    for (const o of wanted.slice(0, cap)) {
      const id = o.client_id ?? this.freshId();
      this.seenIds.add(id);
      if (o.side === 'buy') {
        wire.push({
          side: 'buy', client_id: id, mint: o.mint,
          quote_lamports: BigInt(o.quote_lamports).toString(),
          max_slippage_bps: o.max_slippage_bps,
        });
      } else {
        wire.push({
          side: 'sell', client_id: id, mint: o.mint,
          token_amount: BigInt(o.token_amount).toString(),
          max_slippage_bps: o.max_slippage_bps,
        });
      }
    }
    return wire;
  }

  remember(orders: any[]) {
    for (const order of orders) {
      this.pending.set(order.client_id, {
        order, seq: this.seq, decided_slot: this.slot,
      });
    }
  }
}

let book: Book | null = null;
let leftover = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  leftover += chunk;
  let cut = leftover.indexOf('\n');
  while (cut >= 0) {
    const line = leftover.slice(0, cut).trim();
    leftover = leftover.slice(cut + 1);
    cut = leftover.indexOf('\n');
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      book = new Book(msg);
    } else if (msg.type === 'batch' && book) {
      book.applyBatch(msg);
      const orders = book.encodeOrders(strategy.onBatch(book, msg));
      book.remember(orders);
      process.stdout.write(
        JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n',
      );
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
}
