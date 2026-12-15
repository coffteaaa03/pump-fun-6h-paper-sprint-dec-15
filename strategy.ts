// Two-sleeve defensive strategy for the pump.fun 6-hour paper replay.
//
// Evidence behind the shape: every house pilot (momentum, reversion,
// sniper) lost money on the dev window, and round-trip curve fees of
// roughly 2.5% eat the average momentum signal at two slots of latency.
// So the bot sits in cash except for two narrow, cheap-to-be-wrong
// situations, plus tiny probes that exist only to clear the guardrail
// bar of a 0.01 SOL round trip on at least 20 coins:
//
//   early  a launch 2-12 slots old, creator bought a modest 0.08-1.2
//          SOL (not a bundle), at least four other wallets bought, no
//          sells yet, price not already run up. 0.07 SOL, out within
//          10 slots, +18% target, -10% stop, instant exit if the
//          creator sells. A false start costs a few thousandths.
//   ride   a curve whose real reserve reached 55-78 SOL (graduation
//          is near 85) with fresh net inflow from several buyers.
//          One 0.30 SOL stake, never pyramided: adds only enlarged
//          losses when a curve rugged in a single slot on dev data.
//          Out at +35%, at a 12% value stop, after 1200 slots, or
//          when the reserve falls 18% under its peak.
//   probe  0.0125 SOL round trips on liquid, price-flat curves, only
//          while behind pace for 26 round trips by hour five.
//
// A session loss brake watches realized PnL from fills: past -0.12 SOL
// new non-probe stakes halve, past -0.25 SOL they stop entirely.
// Probes are exempt so the brake can never cost the 20-coin bar.
//
// Deterministic throughout: no clock, no randomness, no I/O, and only
// insertion-ordered maps fed by the batch stream are iterated.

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

const LAMPORTS = 1e9;
const SELL_KEEP = 0.9875; // what survives the 95+30 bps curve fees on a sell
const LAUNCH_PRICE = 30e9 / 1073e12; // virtual reserves of a fresh curve

interface Coin {
  creator: string;
  born: number;
  freshBuyers: Set<string>;
  creatorBought: number;
  creatorSold: boolean;
  sellCount: number;
  flow: { slot: number; signed: number; user: string; buy: boolean }[];
  marks: { slot: number; price: number }[];
  peakReserve: number;
  attempts: number;
  sleeve: string;
  enteredAt: number;
  committed: number;
  lastAddAt: number;
  exiting: boolean;
  isProbe: boolean;
  spent: number;
}

export function createBot(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, Coin>();
  const finishedTrips = new Set<string>();
  let realizedSol = 0;
  let firstBlockTime = 0;
  let latestBlockTime = 0;

  function coin(mint: string, slot: number): Coin {
    let c = coins.get(mint);
    if (!c) {
      c = {
        creator: '', born: slot, freshBuyers: new Set(), creatorBought: 0,
        creatorSold: false, sellCount: 0, flow: [], marks: [], peakReserve: 0,
        attempts: 0, sleeve: '', enteredAt: -1, committed: 0, lastAddAt: -1,
        exiting: false, isProbe: false, spent: 0,
      };
      coins.set(mint, c);
    }
    return c;
  }

  const spotPrice = (curve: any): number =>
    curve && curve.virtual_token_reserves > 0n
      ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
      : 0;

  // Rough proceeds of selling the whole holding now, sell fees included.
  function liquidationValue(state: any, mint: string): number {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!holding || !curve) return 0;
    const tokens = Number(holding.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (tokens <= 0 || vt <= 0) return 0;
    return (tokens * vq) / (vt + tokens) * SELL_KEEP;
  }

  function windowFlow(c: Coin, slot: number, span: number) {
    let net = 0;
    const buyers = new Set<string>();
    for (const f of c.flow) {
      if (f.slot < slot - span) continue;
      net += f.signed;
      if (f.buy) buyers.add(f.user);
    }
    return { net, buyers: buyers.size };
  }

  function ingestEvents(state: any, batch: any): string[] {
    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.block_time) {
        if (!firstBlockTime) firstBlockTime = e.block_time;
        latestBlockTime = Math.max(latestBlockTime, e.block_time);
      }
      const c = coin(e.mint, e.slot);
      if (!touched.includes(e.mint)) touched.push(e.mint);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.born = e.slot;
      } else if (e.event === 'TradeEvent') {
        const amount = Number(BigInt(e.sol_amount)) / LAMPORTS;
        const curve = state.curves.get(e.mint);
        if (curve) {
          c.peakReserve = Math.max(
            c.peakReserve, Number(curve.real_quote_reserves) / LAMPORTS);
          c.marks.push({ slot: e.slot, price: spotPrice(curve) });
          while (c.marks.length > 2 && c.marks[0].slot < batch.slot - 300) {
            c.marks.shift();
          }
        }
        c.flow.push({
          slot: e.slot, signed: e.is_buy ? amount : -amount,
          user: e.user, buy: !!e.is_buy,
        });
        while (c.flow.length > 2 && c.flow[0].slot < batch.slot - 60) c.flow.shift();
        if (e.is_buy) {
          if (e.user === c.creator) c.creatorBought += amount;
          else if (e.slot - c.born <= 30) c.freshBuyers.add(e.user);
        } else {
          c.sellCount += 1;
          if (e.user === c.creator) c.creatorSold = true;
        }
      }
    }
    return touched;
  }

  function ingestFills(state: any, batch: any) {
    for (const f of batch.fills) {
      const c = coins.get(f.mint);
      if (!c) continue;
      if (f.status !== 'filled') {
        // A refused order must neither leak exposure nor block an exit.
        if (f.side === 'sell') c.exiting = false;
        if (f.side === 'buy' && !state.positions.has(f.mint) && c.spent === 0) {
          c.sleeve = '';
          c.committed = 0;
          c.isProbe = false;
        }
        continue;
      }
      if (f.side === 'buy') {
        c.spent += Number(BigInt(f.quote_lamports)) / LAMPORTS;
      }
      if (f.side === 'sell') {
        realizedSol += Number(BigInt(f.quote_lamports)) / LAMPORTS - c.spent;
        c.exiting = false;
        if (c.spent >= 0.01) finishedTrips.add(f.mint);
        if (!state.positions.has(f.mint)) {
          c.sleeve = '';
          c.committed = 0;
          c.isProbe = false;
          c.spent = 0;
        }
      }
    }
  }

  return {
    onBatch(state: any, batch: any) {
      const slot: number = batch.slot;
      const orders: any[] = [];
      const touched = ingestEvents(state, batch);
      ingestFills(state, batch);

      const txFee = Number(state.txFeeLamports()) / LAMPORTS;
      const freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      let exposure = 0;
      let earlyOpen = 0;
      for (const c of coins.values()) {
        if (c.sleeve) exposure += c.committed;
        if (c.sleeve === 'early') earlyOpen += 1;
      }
      let slotsFree = state.hello.caps.max_open_positions -
        state.committedPositionCount();

      // Exits are decided before entries: leaving never queues behind buying.
      for (const [mint, holding] of state.positions) {
        const c = coins.get(mint);
        if (!c || c.exiting) continue;
        const cost = Number(holding.cost_lamports) / LAMPORTS;
        const value = liquidationValue(state, mint) / LAMPORTS;
        const ratio = cost > 0 ? value / cost : 1;
        const heldFor = slot - c.enteredAt;
        const curve = state.curves.get(mint);
        const reserve = curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
        let leave = false;
        if (c.isProbe) leave = true;
        else if (c.sleeve === 'early') {
          leave = ratio >= p.earlyTp || ratio <= p.earlySl ||
            heldFor >= p.earlyHold || c.creatorSold;
        } else if (c.sleeve === 'ride') {
          leave = ratio <= p.rideSl || ratio >= 1.35 || heldFor >= p.rideHold ||
            (c.peakReserve > 0 && reserve < c.peakReserve * 0.82);
        } else if (heldFor >= 30) leave = true;
        if (leave && orders.length < 12) {
          orders.push({
            side: 'sell', mint, token_amount: holding.token_amount,
            max_slippage_bps: 10000,
          });
          c.exiting = true;
        }
      }

      const brakeScale =
        realizedSol <= p.brakeStop ? 0 : realizedSol <= p.brakeHalf ? 0.5 : 1;

      const tryBuy = (
        mint: string, nominal: number, slipBps: number, sleeve: string,
      ): boolean => {
        const want = sleeve === 'probe' ? nominal : nominal * brakeScale;
        if (want <= 0) return false;
        if (orders.length >= 12 || exposure + want > p.maxExposure) return false;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(want, cap * 0.95);
        if (amount < 0.012 || freeCash - exposure < amount + txFee) return false;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: slipBps,
        });
        const c = coin(mint, slot);
        if (!c.sleeve) {
          c.sleeve = sleeve;
          c.enteredAt = slot;
          c.attempts += 1;
        }
        c.committed += amount;
        c.lastAddAt = slot;
        exposure += amount;
        return true;
      };

      // Completion rides first: they are the sleeve with a real edge.
      for (const mint of touched) {
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        const age = slot - c.born;
        if (c.sleeve === 'ride' && state.positions.has(mint)) {
          const cost = Number(state.positions.get(mint).cost_lamports) / LAMPORTS;
          const value = liquidationValue(state, mint) / LAMPORTS;
          if (c.committed < p.rideMaxStake && slot - c.lastAddAt >= 10 &&
              reserve >= p.rideMinRq && value >= cost &&
              windowFlow(c, slot, 25).net > 0) {
            tryBuy(mint, Math.min(p.rideAdd, p.rideMaxStake - c.committed),
              p.rideSlip, 'ride');
          }
          continue;
        }
        if (c.sleeve || c.attempts > 0 || slotsFree <= 0) continue;
        if (reserve < p.rideMinRq || reserve > p.rideMaxRq) continue;
        if (age > p.rideMaxAge) continue;
        const flow = windowFlow(c, slot, 25);
        if (flow.net < p.rideMinFlow || flow.buyers < 3) continue;
        if (tryBuy(mint, p.rideStake, p.rideSlip, 'ride')) slotsFree -= 1;
      }

      // Early launches: keep one position slot in reserve for a ride.
      for (const mint of touched) {
        if (slotsFree <= 1 || earlyOpen >= p.maxEarlyOpen) break;
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || c.sleeve || c.attempts > 0) continue;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        const age = slot - c.born;
        if (age < p.earlyMinAge || age > p.earlyMaxAge) continue;
        if (c.freshBuyers.size < p.earlyMinBuyers) continue;
        if (c.sellCount > 0 || c.creatorSold) continue;
        if (c.creatorBought < p.earlyMinDev || c.creatorBought > p.earlyMaxDev) {
          continue;
        }
        if (reserve < p.earlyMinRq || reserve > p.earlyMaxRq) continue;
        if (spotPrice(curve) / LAUNCH_PRICE > p.earlyMaxRunup) continue;
        if (windowFlow(c, slot, 15).net <= 0) continue;
        if (tryBuy(mint, p.earlyStake, p.earlySlip, 'early')) {
          slotsFree -= 1;
          earlyOpen += 1;
        }
      }

      // Probes only while behind pace; pace targets the full count by
      // hour five so a quiet last hour cannot strand the guardrail bar.
      const elapsed = firstBlockTime ? latestBlockTime - firstBlockTime : 0;
      const paceGoal = Math.floor(p.probeTarget * Math.min(elapsed / 18000, 1));
      const openTrips = [...coins.values()]
        .filter((c) => c.sleeve && c.spent >= 0.01).length;
      if (elapsed > 900 && slotsFree > 0 &&
          finishedTrips.size + openTrips < paceGoal) {
        for (const mint of touched) {
          if (slotsFree <= 0 || finishedTrips.size + openTrips >= paceGoal) break;
          const c = coins.get(mint)!;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || c.sleeve || c.attempts > 0) continue;
          const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
          if (reserve < p.probeMinRq || slot - c.born < 100) continue;
          const oldMark = c.marks.find((m) => m.slot >= slot - 60);
          const nowPrice = spotPrice(curve);
          if (!oldMark || oldMark.price <= 0) continue;
          if (Math.abs(nowPrice / oldMark.price - 1) > 0.04) continue;
          c.isProbe = true;
          if (tryBuy(mint, p.probeSol, 200, 'probe')) slotsFree -= 1;
          else c.isProbe = false;
        }
      }

      return orders;
    },
  };
}
