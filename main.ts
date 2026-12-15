// Entry point for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// Self-contained wire shim: reads hello/batch/done JSON lines on stdin,
// keeps account, positions, curve reserves and pending orders current,
// asks strategy.ts for orders on every batch, and writes exactly one
// reply line per batch echoing its seq. No network, no clock, no
// randomness: the two graded executions produce identical action logs.

import { createBot, DEFAULT_PARAMS } from './strategy.ts';

const bot = createBot(DEFAULT_PARAMS);

class State {
  hello: any;
  seq = -1;
  slot = -1;
  cash: bigint;
  positions = new Map<string, { token_amount: bigint; cost_lamports: bigint }>();
  curves = new Map<string, any>();
  pending = new Map<string, { order: any; seq: number; decided_slot: number }>();
  usedIds = new Set<string>();
  nextId = 1;

  constructor(hello: any) {
    this.hello = hello;
    this.cash = BigInt(hello.capital.lamports);
  }

  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) +
      BigInt(this.hello.fees.priority_fee_lamports);
  }

  maxBuyLamports(mint: string): bigint {
    const curve = this.curves.get(mint);
    if (!curve || curve.complete) return 0n;
    return curve.real_quote_reserves *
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
    const tx = this.txFeeLamports();
    for (const p of this.pending.values()) {
      free -= tx;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports);
    }
    return free;
  }

  curve(mint: string, createdSlot: number | null, slot: number): any {
    let c = this.curves.get(mint);
    if (!c) {
      c = {
        mint, created_slot: createdSlot,
        virtual_token_reserves: 0n, virtual_quote_reserves: 0n,
        real_token_reserves: 0n, real_quote_reserves: 0n,
        reserves_slot: slot, trades: 0, complete: false,
      };
      this.curves.set(mint, c);
    }
    return c;
  }

  setReserves(c: any, e: any, slot: number) {
    c.virtual_token_reserves = BigInt(e.virtual_token_reserves);
    c.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
    c.real_token_reserves = BigInt(e.real_token_reserves);
    c.real_quote_reserves = BigInt(e.real_quote_reserves ?? '0');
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
      const existing = this.curves.get(m.mint);
      if (existing && m.slot < existing.reserves_slot) continue;
      this.setReserves(this.curve(m.mint, null, m.slot), m, m.slot);
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = this.curve(e.mint, e.slot, e.slot);
        c.created_slot = e.slot;
        this.setReserves(c, e, e.slot);
        c.real_quote_reserves = 0n;
      } else if (e.event === 'TradeEvent') {
        const c = this.curve(e.mint, null, e.slot);
        this.setReserves(c, e, e.slot);
        c.trades += 1;
      } else {
        this.curve(e.mint, null, e.slot).complete = true;
      }
    }
  }

  toWireOrders(result: any): any[] {
    if (!result) return [];
    const cap = this.hello.caps.max_orders_per_batch;
    const orders: any[] = [];
    for (const o of result.slice(0, cap)) {
      let id = o.client_id;
      if (!id) {
        do { id = `o${this.nextId++}`; } while (this.usedIds.has(id));
      }
      this.usedIds.add(id);
      if (o.side === 'buy') {
        orders.push({
          side: 'buy', client_id: id, mint: o.mint,
          quote_lamports: BigInt(o.quote_lamports).toString(),
          max_slippage_bps: o.max_slippage_bps,
        });
      } else {
        orders.push({
          side: 'sell', client_id: id, mint: o.mint,
          token_amount: BigInt(o.token_amount).toString(),
          max_slippage_bps: o.max_slippage_bps,
        });
      }
    }
    return orders;
  }

  record(orders: any[]) {
    for (const order of orders) {
      this.pending.set(order.client_id, {
        order, seq: this.seq, decided_slot: this.slot,
      });
    }
  }
}

let state: State | null = null;
let buffer = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  buffer += chunk;
  let cut = buffer.indexOf('\n');
  while (cut >= 0) {
    const line = buffer.slice(0, cut).trim();
    buffer = buffer.slice(cut + 1);
    cut = buffer.indexOf('\n');
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      state = new State(msg);
    } else if (msg.type === 'batch' && state) {
      state.applyBatch(msg);
      const orders = state.toWireOrders(bot.onBatch(state, msg));
      state.record(orders);
      process.stdout.write(
        JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n',
      );
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
}
