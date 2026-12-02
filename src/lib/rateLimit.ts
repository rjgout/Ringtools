// Eenvoudige in-memory rate limiter. Dit proces draait als één container-
// instantie (geen horizontale schaling), dus in-memory state is hier
// voldoende en voorkomt een afhankelijkheid van Redis of een andere externe
// dienst.

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();

export function rateLimit(key: string, limit: number, windowMs: number): { allowed: boolean; retryAfterMs: number } {
  const now = Date.now();
  const bucket = buckets.get(key);

  if (!bucket || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterMs: 0 };
  }

  if (bucket.count >= limit) {
    return { allowed: false, retryAfterMs: bucket.resetAt - now };
  }

  bucket.count += 1;
  return { allowed: true, retryAfterMs: 0 };
}

/** Geeft één aanvraag terug die niet door de gebruiker maar door een mislukte verzending is "opgebruikt" (zodat een storing de gebruiker niet blokkeert). */
export function refundRateLimit(key: string): void {
  const bucket = buckets.get(key);
  if (bucket && bucket.count > 0) bucket.count -= 1;
}

// Opruimen van oude buckets om geheugengroei te voorkomen bij lange uptime.
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}, 10 * 60 * 1000).unref?.();
