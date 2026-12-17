import crypto from 'node:crypto';

export function createDeliveryStore({ ttlMs = 300000, maxEntries = 500, nowFn = () => Date.now() } = {}) {
  const queues = new Map();
  const completed = new Map();
  const inflight = new Map();
  const interruptEpochs = new Map();

  const getInterruptEpoch = (lockKey) => interruptEpochs.get(lockKey) || 0;
  const bumpInterruptEpoch = (lockKey) => {
    const next = getInterruptEpoch(lockKey) + 1;
    interruptEpochs.set(lockKey, next);
    return next;
  };

  function pruneExpired() {
    const now = nowFn();
    for (const [k, entry] of completed.entries()) {
      if (now > entry.expiresAt) completed.delete(k);
    }
    while (completed.size > maxEntries) {
      const oldestKey = completed.keys().next().value;
      if (oldestKey === undefined) break;
      completed.delete(oldestKey);
    }
  }

  function runSerialized(lockKey, fn) {
    const prev = queues.get(lockKey) || Promise.resolve();
    const next = prev.then(
      () => fn(),
      () => fn(),
    );
    const cleanup = () => {
      if (queues.get(lockKey) === tail) queues.delete(lockKey);
    };
    const tail = next.then(cleanup, cleanup);
    queues.set(lockKey, tail);
    return next;
  }

  async function executeWithIdempotency({ scopeKey, idempotencyKey, lockKey, minTtlMs = 0, fn }) {
    pruneExpired();
    const deliveryId = idempotencyKey ? `${scopeKey}:${idempotencyKey}` : null;
    const effectiveTtl = Math.max(ttlMs, Number.isFinite(minTtlMs) ? minTtlMs : 0);

    if (deliveryId) {
      const cached = completed.get(deliveryId);
      if (cached && nowFn() <= cached.expiresAt) {
        cached.expiresAt = Math.max(cached.expiresAt, nowFn() + effectiveTtl);
        return { ...cached.result, delivery_id: cached.receiptId, deduplicated: true };
      }
      const pending = inflight.get(deliveryId);
      if (pending) {
        const result = await pending;
        return { ...result, deduplicated: true };
      }
    }

    const receiptId = idempotencyKey
      ? `dlv_${crypto.createHash('sha256').update(deliveryId).digest('hex').slice(0, 16)}`
      : `dlv_${crypto.randomBytes(8).toString('hex')}`;

    const runPromise = runSerialized(lockKey, async () => {
      const res = await fn();
      const enriched = { ...res, delivery_id: receiptId };
      if (deliveryId) {
        const now = nowFn();
        completed.set(deliveryId, { receiptId, result: enriched, storedAt: now, expiresAt: now + effectiveTtl });
        pruneExpired();
      }
      return enriched;
    });

    if (deliveryId) {
      inflight.set(deliveryId, runPromise);
      const clearInflight = () => {
        if (inflight.get(deliveryId) === runPromise) inflight.delete(deliveryId);
      };
      runPromise.then(clearInflight, clearInflight);
    }

    return await runPromise;
  }

  return {
    runSerialized,
    executeWithIdempotency,
    getInterruptEpoch,
    bumpInterruptEpoch,
    size: () => completed.size,
  };
}
