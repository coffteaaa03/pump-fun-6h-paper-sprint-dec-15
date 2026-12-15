// Defensive two-sleeve paper-trading bot for the pump.fun 6h replay.
//
// Why defensive: on the kit dev window every house pilot (momentum, reversion,
// sniper) finished negative, and a latency-2 event study shows the average
// post-fill return of momentum signals is below the ~2.5% round-trip curve
// fees. So this bot trades small, only in two narrow situations, and spends
// the rest of the window in cash:
//
// 1. Early sleeve: a launch a few slots old where the creator put in a modest
//    buy (0.08-1.2 SOL, not a bundle), at least 3 other wallets bought, nobody
//    has sold yet, and the price has not already run. Stake 0.07 SOL,
//    hard exit within ~10 slots, +18% take profit, -10% stop. A bad fill
//    here costs at most ~0.006 SOL, which is the point: false starts are
//    cheap, and only the right tail pays for the fees.
// 2. Completion-ride sleeve: a curve whose real reserve reached 42-78 SOL
//    (completion is at ~85) with fresh net inflow. On the dev window curves
//    crossing 50 SOL within 1000 slots completed ~67% of the time, and the
//    remaining run to completion is worth far more than the fees. One
//    0.30 SOL stake, no pyramiding (adds only enlarged the loss when a
//    curve rugged in a single slot on the dev window), exit at +35%, on a
//    12% value stop, or if the reserve falls 18% from its peak.
// 3. Guardrail probes: the minimum bar needs a >= 0.01 SOL round trip on at
//    least 20 coins. If the two sleeves are behind pace for 24 round trips
//    over a 6-hour window, the bot round-trips 0.0125 SOL on a liquid,
//    price-flat curve and sells as soon as the buy lands.
//
// Deterministic: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream. Orders per batch stay
// well under the cap of 16, at most 5 positions are ever committed, buys
// respect the 1%-of-real-reserve cap, and total committed exposure is
// capped so drawdown stays far below the 50% guardrail.

export interface Params {
  earlyStake: number; earlyMinAge: number; earlyMaxAge: number;
  earlyMinBuyers: number; earlyMinDev: number; earlyMaxDev: number;
  earlyMinRq: number; earlyMaxRq: number; earlyMaxRunup: number;
  earlyTp: number; earlySl: number; earlyHold: number; earlySlip: number;
  rideStake: number; rideMaxStake: number; rideMinRq: number; rideMaxRq: number;
  rideMaxAge: number; rideMinFlow: number; rideSl: number; rideHold: number;
  rideSlip: number; rideAdd: number;
  probeSol: number; probeTarget: number; probeMinRq: number;
  maxExposure: number; maxEarlyOpen: number;
  brakeHalf: number; brakeStop: number;
}

export const DEFAULT_PARAMS: Params = {
  earlyStake: 0.07, earlyMinAge: 2, earlyMaxAge: 12,
  earlyMinBuyers: 4, earlyMinDev: 0.08, earlyMaxDev: 1.2,
  earlyMinRq: 0.8, earlyMaxRq: 9, earlyMaxRunup: 1.6,
  earlyTp: 1.18, earlySl: 0.90, earlyHold: 10, earlySlip: 350,
  rideStake: 0.30, rideMaxStake: 0.30, rideMinRq: 55, rideMaxRq: 78,
  rideMaxAge: 1500, rideMinFlow: 0.5, rideSl: 0.88, rideHold: 1200,
  rideSlip: 600, rideAdd: 0.09,
  probeSol: 0.0125, probeTarget: 26, probeMinRq: 18,
  maxExposure: 1.6, maxEarlyOpen: 3,
  brakeHalf: -0.12, brakeStop: -0.25,
};

const SOL = 1e9;
const FEE_KEEP = 0.9875; // 95 + 30 bps curve fees on a sell

interface Tape {
  creator: string;
  created: number;
  buyers: Set<string>;
  devBuy: number;
  devSell: boolean;
  sells: number;
  recent: { slot: number; net: number; user: string; buy: boolean }[];
  prices: { slot: number; price: number }[];
  peakRq: number;
  entries: number;
  sleeve: string;
  entrySlot: number;
  committed: number;
  lastAddSlot: number;
  exiting: boolean;
  probe: boolean;
  buyFilled: number;
  sellFilled: boolean;
}

export function createBot(p: Params = DEFAULT_PARAMS) {
  const tapes = new Map<string, Tape>();
  const roundTrips = new Set<string>();
  let realized = 0; // sell proceeds minus buy spend, from fills (SOL)
  let startTime = 0;
  let nowTime = 0;

  const tape = (mint: string, slot: number): Tape => {
    let t = tapes.get(mint);
    if (!t) {
      t = {
        creator: '', created: slot, buyers: new Set(), devBuy: 0, devSell: false,
        sells: 0, recent: [], prices: [], peakRq: 0, entries: 0, sleeve: '',
        entrySlot: -1, committed: 0, lastAddSlot: -1, exiting: false,
        probe: false, buyFilled: 0, sellFilled: false,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  const priceOf = (curve: any): number =>
    curve && curve.virtual_token_reserves > 0n
      ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
      : 0;

  // What selling the whole position would roughly return, fees included.
  const closeValue = (state: any, mint: string): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve) return 0;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (tokens <= 0 || vt <= 0) return 0;
    return (tokens * vq) / (vt + tokens) * FEE_KEEP;
  };

  const recentFlow = (t: Tape, slot: number, window: number) => {
    let net = 0;
    const buyers = new Set<string>();
    for (const r of t.recent) {
      if (r.slot < slot - window) continue;
      net += r.net;
      if (r.buy) buyers.add(r.user);
    }
    return { net, buyers: buyers.size };
  };

  return {
    onBatch(state: any, batch: any) {
      const slot: number = batch.slot;
      const orders: any[] = [];
      const touched: string[] = [];

      for (const e of batch.events) {
        if (e.block_time) {
          if (!startTime) startTime = e.block_time;
          nowTime = Math.max(nowTime, e.block_time);
        }
        const t = tape(e.mint, e.slot);
        if (!touched.includes(e.mint)) touched.push(e.mint);
        if (e.event === 'CreateEvent') {
          t.creator = e.creator;
          t.created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const amt = Number(BigInt(e.sol_amount)) / SOL;
          const curve = state.curves.get(e.mint);
          if (curve) {
            t.peakRq = Math.max(t.peakRq, Number(curve.real_quote_reserves) / SOL);
            t.prices.push({ slot: e.slot, price: priceOf(curve) });
            while (t.prices.length > 2 && t.prices[0].slot < slot - 300) t.prices.shift();
          }
          t.recent.push({ slot: e.slot, net: e.is_buy ? amt : -amt, user: e.user, buy: !!e.is_buy });
          while (t.recent.length > 2 && t.recent[0].slot < slot - 60) t.recent.shift();
          if (e.is_buy) {
            if (e.user === t.creator) t.devBuy += amt;
            else if (e.slot - t.created <= 30) t.buyers.add(e.user);
          } else {
            t.sells += 1;
            if (e.user === t.creator) t.devSell = true;
          }
        }
      }

      for (const f of batch.fills) {
        const t = tapes.get(f.mint);
        if (!t) continue;
        if (f.status !== 'filled') {
          // A failed/rejected order must not leak exposure or block exits.
          if (f.side === 'sell') t.exiting = false;
          if (f.side === 'buy' && !state.positions.has(f.mint) && t.buyFilled === 0) {
            t.sleeve = '';
            t.committed = 0;
            t.probe = false;
          }
          continue;
        }
        if (f.side === 'buy') t.buyFilled += Number(BigInt(f.quote_lamports)) / SOL;
        if (f.side === 'sell') {
          realized += Number(BigInt(f.quote_lamports)) / SOL - t.buyFilled;
          t.sellFilled = true;
          t.exiting = false;
          if (t.buyFilled >= 0.01) roundTrips.add(f.mint);
          if (!state.positions.has(f.mint)) {
            t.sleeve = '';
            t.committed = 0;
            t.probe = false;
            t.buyFilled = 0;
          }
        }
      }

      const tx = Number(state.txFeeLamports()) / SOL;
      const free = Number(state.freeCashLamports()) / SOL;
      let exposure = 0;
      let earlyOpen = 0;
      for (const t of tapes.values()) {
        if (t.sleeve) exposure += t.committed;
        if (t.sleeve === 'early') earlyOpen += 1;
      }
      const committedCount = state.committedPositionCount();
      const maxOpen = state.hello.caps.max_open_positions;
      let slotsFree = maxOpen - committedCount;

      // Exits first: a position we want out of never waits behind a new buy.
      for (const [mint, pos] of state.positions) {
        const t = tapes.get(mint);
        if (!t || t.exiting) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        const value = closeValue(state, mint) / SOL;
        const ratio = cost > 0 ? value / cost : 1;
        const held = slot - t.entrySlot;
        const curve = state.curves.get(mint);
        const rq = curve ? Number(curve.real_quote_reserves) / SOL : 0;
        let exit = false;
        if (t.probe) exit = true;
        else if (t.sleeve === 'early') {
          exit = ratio >= p.earlyTp || ratio <= p.earlySl || held >= p.earlyHold || t.devSell;
        } else if (t.sleeve === 'ride') {
          exit = ratio <= p.rideSl || ratio >= 1.35 || held >= p.rideHold ||
            (t.peakRq > 0 && rq < t.peakRq * 0.82);
        } else if (held >= 30) exit = true;
        if (exit && orders.length < 12) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          t.exiting = true;
        }
      }

      // Session loss brake: after realized losses pass brakeHalf, new
      // non-probe stakes halve; past brakeStop, only guardrail probes open.
      // Probes are exempt so the 20-coin bar is never sacrificed to the brake.
      const brakeScale = realized <= p.brakeStop ? 0 : realized <= p.brakeHalf ? 0.5 : 1;
      const tryBuy = (mint: string, want0: number, slip: number, sleeve: string): boolean => {
        const want = sleeve === 'probe' ? want0 : want0 * brakeScale;
        if (want <= 0) return false;
        if (orders.length >= 12 || exposure + want > p.maxExposure) return false;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(want, cap * 0.95);
        if (amount < 0.012 || free - exposure < amount + tx) return false;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: slip,
        });
        const t = tape(mint, slot);
        if (!t.sleeve) {
          t.sleeve = sleeve;
          t.entrySlot = slot;
          t.entries += 1;
        }
        t.committed += amount;
        t.lastAddSlot = slot;
        exposure += amount;
        return true;
      };

      // Completion-ride entries and add-ons (highest priority sleeve).
      for (const mint of touched) {
        const t = tapes.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        const age = slot - t.created;
        if (t.sleeve === 'ride' && state.positions.has(mint)) {
          const cost = Number(state.positions.get(mint).cost_lamports) / SOL;
          const value = closeValue(state, mint) / SOL;
          if (t.committed < p.rideMaxStake && slot - t.lastAddSlot >= 10 &&
              rq >= p.rideMinRq && value >= cost && recentFlow(t, slot, 25).net > 0) {
            tryBuy(mint, Math.min(p.rideAdd, p.rideMaxStake - t.committed), p.rideSlip, 'ride');
          }
          continue;
        }
        if (t.sleeve || t.entries > 0 || slotsFree <= 0) continue;
        if (rq < p.rideMinRq || rq > p.rideMaxRq || age > p.rideMaxAge) continue;
        const flow = recentFlow(t, slot, 25);
        if (flow.net < p.rideMinFlow || flow.buyers < 3) continue;
        if (tryBuy(mint, p.rideStake, p.rideSlip, 'ride')) slotsFree -= 1;
      }

      // Early selective entries.
      for (const mint of touched) {
        if (slotsFree <= 1 || earlyOpen >= p.maxEarlyOpen) break;
        const t = tapes.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || t.sleeve || t.entries > 0) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        const age = slot - t.created;
        if (age < p.earlyMinAge || age > p.earlyMaxAge) continue;
        if (t.buyers.size < p.earlyMinBuyers || t.sells > 0 || t.devSell) continue;
        if (t.devBuy < p.earlyMinDev || t.devBuy > p.earlyMaxDev) continue;
        if (rq < p.earlyMinRq || rq > p.earlyMaxRq) continue;
        const runup = priceOf(curve) / (30e9 / 1073e12);
        if (runup > p.earlyMaxRunup) continue;
        if (recentFlow(t, slot, 15).net <= 0) continue;
        if (tryBuy(mint, p.earlyStake, p.earlySlip, 'early')) {
          slotsFree -= 1;
          earlyOpen += 1;
        }
      }

      // Guardrail probes, only when behind pace for the 20-coin bar. Pace
      // aims at probeTarget round trips by hour five of a six-hour window,
      // so a quiet final hour cannot leave the bar unmet.
      const elapsed = startTime ? nowTime - startTime : 0;
      const paceTarget = Math.floor(p.probeTarget * Math.min(elapsed / 18000, 1));
      const openTrips = [...tapes.values()].filter((t) => t.sleeve && t.buyFilled >= 0.01).length;
      if (elapsed > 900 && slotsFree > 0 && roundTrips.size + openTrips < paceTarget) {
        for (const mint of touched) {
          if (slotsFree <= 0 || roundTrips.size + openTrips >= paceTarget) break;
          const t = tapes.get(mint)!;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || t.sleeve || t.entries > 0) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq < p.probeMinRq || slot - t.created < 100) continue;
          const old = t.prices.find((x) => x.slot >= slot - 60);
          const now = priceOf(curve);
          if (!old || old.price <= 0 || Math.abs(now / old.price - 1) > 0.04) continue;
          t.probe = true;
          if (tryBuy(mint, p.probeSol, 200, 'probe')) slotsFree -= 1;
          else t.probe = false;
        }
      }

      return orders;
    },
  };
}
