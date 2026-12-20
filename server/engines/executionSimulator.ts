import type {
  SimulatedOrderRequest,
  SimulatedOrderResult,
} from '../../src/types/market.ts';

function roundDownToStep(value: number, step: number | null | undefined): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!step || !Number.isFinite(step) || step <= 0) return Number(value.toFixed(8));
  const units = Math.floor((value + 1e-12) / step);
  const decimals = Math.min(10, Math.max(0, Math.ceil(-Math.log10(step))));
  return Number((units * step).toFixed(decimals));
}

function roundToTick(price: number, tickSize: number | null | undefined): number {
  if (!Number.isFinite(price) || price <= 0) return 0;
  if (!tickSize || !Number.isFinite(tickSize) || tickSize <= 0) return Number(price.toFixed(8));
  const units = Math.round(price / tickSize);
  const decimals = Math.min(10, Math.max(0, Math.ceil(-Math.log10(tickSize))));
  return Number((units * tickSize).toFixed(decimals));
}

/**
 * Pure exchange-specific order execution simulator (Phase 4).
 *
 * Strictly simulation / research validation ONLY — never submits live orders and
 * permanently enforces execution_enabled = false and signal_approved = false.
 */
export function simulateExchangeOrderExecution(req: SimulatedOrderRequest): SimulatedOrderResult {
  const rejectionReasons: string[] = [];
  const { contract, orderBook } = req;

  if (!contract || !contract.verified || !contract.active) {
    rejectionReasons.push(`Contract ${req.exchange.toUpperCase()} ${req.exchangeSymbol} is inactive or unverified`);
  }
  if (contract.exchange !== req.exchange || contract.exchangeSymbol !== req.exchangeSymbol) {
    rejectionReasons.push('Contract exchange/symbol mismatch with order request');
  }
  if (!Number.isFinite(req.requestedPrice) || req.requestedPrice <= 0) {
    rejectionReasons.push('requestedPrice must be a finite positive number');
  }
  if (!Number.isFinite(req.requestedBaseQty) || req.requestedBaseQty <= 0) {
    rejectionReasons.push('requestedBaseQty must be a finite positive number');
  }
  if (!orderBook || !orderBook.quantityNormalized) {
    rejectionReasons.push('Normalized L2 order book snapshot is required for execution simulation');
  }

  const maxLev = req.maxLeverage && Number.isFinite(req.maxLeverage) && req.maxLeverage > 0 ? req.maxLeverage : 5;
  if (req.leverage !== undefined && (!Number.isFinite(req.leverage) || req.leverage <= 0 || req.leverage > maxLev)) {
    rejectionReasons.push(`Requested leverage (${req.leverage}) exceeds max allowed leverage (${maxLev}x)`);
  }

  const multiplier =
    contract.contractMultiplier && Number.isFinite(contract.contractMultiplier) && contract.contractMultiplier > 0
      ? contract.contractMultiplier
      : 1;
  const normalizedPrice = roundToTick(req.requestedPrice, contract.tickSize);
  const normalizedBaseQty = roundDownToStep(req.requestedBaseQty, contract.quantityStep);
  const notionalUsdt = normalizedPrice * normalizedBaseQty * multiplier;

  if (contract.minOrderQty && normalizedBaseQty < contract.minOrderQty) {
    rejectionReasons.push(`Normalized qty ${normalizedBaseQty} below minOrderQty ${contract.minOrderQty}`);
  }
  if (contract.maxOrderQty && normalizedBaseQty > contract.maxOrderQty) {
    rejectionReasons.push(`Normalized qty ${normalizedBaseQty} exceeds maxOrderQty ${contract.maxOrderQty}`);
  }
  if (contract.minNotional && notionalUsdt < contract.minNotional) {
    rejectionReasons.push(`Order notional $${notionalUsdt.toFixed(2)} below minNotional $${contract.minNotional}`);
  }

  const bestBid = orderBook?.bids?.[0]?.price ?? null;
  const bestAsk = orderBook?.asks?.[0]?.price ?? null;
  const midPrice = bestBid && bestAsk && bestBid > 0 && bestAsk >= bestBid ? (bestBid + bestAsk) / 2 : null;
  const spreadBps =
    bestBid && bestAsk && midPrice && midPrice > 0
      ? Number((((bestAsk - bestBid) / midPrice) * 10_000).toFixed(4))
      : null;

  // Walk L2 order book to simulate realistic VWAP fill for MARKET orders (or crossing LIMIT orders)
  const bookSide = req.side === 'LONG' ? orderBook?.asks ?? [] : orderBook?.bids ?? [];
  let remainingQty = normalizedBaseQty;
  let filledNotional = 0;
  let filledQty = 0;

  if (normalizedBaseQty > 0 && bookSide.length > 0) {
    for (const level of bookSide) {
      if (remainingQty <= 0) break;
      const qty = level.baseQuantity;
      if (!Number.isFinite(level.price) || level.price <= 0 || qty === null || !Number.isFinite(qty) || qty <= 0) {
        continue;
      }
      if (req.orderType === 'LIMIT') {
        const marketable = req.side === 'LONG' ? level.price <= normalizedPrice : level.price >= normalizedPrice;
        if (!marketable) break;
      }
      const takeQty = Math.min(remainingQty, qty);
      filledNotional += takeQty * level.price;
      filledQty += takeQty;
      remainingQty -= takeQty;
    }
  }

  const liquiditySufficient =
    req.orderType === 'LIMIT'
      ? normalizedBaseQty > 0 && rejectionReasons.length === 0
      : filledQty >= normalizedBaseQty - 1e-9 && normalizedBaseQty > 0;

  if (req.orderType === 'MARKET' && !liquiditySufficient) {
    rejectionReasons.push(
      `Insufficient visible L2 book liquidity: filled ${filledQty.toFixed(6)} / ${normalizedBaseQty.toFixed(6)} base units`
    );
  }

  const rawVwapFill =
    filledQty > 0
      ? filledNotional / filledQty
      : req.orderType === 'LIMIT'
        ? normalizedPrice
        : req.side === 'LONG'
          ? bestAsk ?? normalizedPrice
          : bestBid ?? normalizedPrice;

  const extraSlipBps = Math.max(0, Number.isFinite(req.slippageBps) ? (req.slippageBps as number) : 0);
  const slipRatio = extraSlipBps / 10_000;
  const estimatedFillPrice =
    rawVwapFill > 0
      ? Number(
          (req.side === 'LONG' ? rawVwapFill * (1 + slipRatio) : rawVwapFill * (1 - slipRatio)).toFixed(6)
        )
      : null;

  const estimatedSlippageBps =
    estimatedFillPrice !== null && midPrice && midPrice > 0
      ? Number(
          (
            ((req.side === 'LONG' ? estimatedFillPrice - midPrice : midPrice - estimatedFillPrice) / midPrice) *
            10_000
          ).toFixed(4)
        )
      : null;

  const feeBps = Math.max(0, Number.isFinite(req.feeBps) ? (req.feeBps as number) : req.orderType === 'LIMIT' ? 2 : 5);
  const estimatedFeeUsdt =
    estimatedFillPrice !== null && normalizedBaseQty > 0
      ? Number(((estimatedFillPrice * normalizedBaseQty * multiplier * feeBps) / 10_000).toFixed(4))
      : null;

  return {
    accepted: rejectionReasons.length === 0,
    exchange: req.exchange,
    exchangeSymbol: req.exchangeSymbol,
    side: req.side,
    orderType: req.orderType,
    normalizedPrice: normalizedPrice > 0 ? normalizedPrice : null,
    normalizedBaseQty: normalizedBaseQty > 0 ? normalizedBaseQty : null,
    notionalUsdt: notionalUsdt > 0 ? Number(notionalUsdt.toFixed(2)) : null,
    estimatedFillPrice,
    spreadBps,
    estimatedSlippageBps,
    estimatedFeeUsdt,
    liquiditySufficient,
    rejectionReasons,
    execution_enabled: false,
    signal_approved: false,
  };
}
