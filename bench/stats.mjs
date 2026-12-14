// Deterministic statistics helpers for T09 (no external deps).

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  // Linear interpolation between closest ranks (numpy default / type 7).
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  const frac = rank - lo;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * frac;
}

export function summarize(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (!nums.length) {
    return { n: 0, min: null, p50: null, p95: null, max: null, mean: null, sd: null, cv: null };
  }
  const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
  const variance =
    nums.length > 1
      ? nums.reduce((a, b) => a + (b - mean) ** 2, 0) / (nums.length - 1)
      : 0;
  const sd = Math.sqrt(variance);
  return {
    n: nums.length,
    min: Math.min(...nums),
    p50: percentile(nums, 50),
    p95: percentile(nums, 95),
    max: Math.max(...nums),
    mean,
    sd,
    cv: mean === 0 ? null : sd / Math.abs(mean),
  };
}

export function rate(numerator, denominator) {
  if (!denominator) return null;
  return numerator / denominator;
}

// Reduction of treatment vs baseline means: 1 - treatment/baseline.
export function reduction(baselineMean, treatmentMean) {
  if (baselineMean === null || treatmentMean === null) return null;
  if (baselineMean === 0) return null;
  return 1 - treatmentMean / baselineMean;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Paired bootstrap CI for reduction of means with a fixed seed, so the
// report is reproducible bit-for-bit on rerun. Pairs are
// {baseline, treatment} numbers measured on the same task/rep index.
export function pairedBootstrapReduction(pairs, { resamples = 10000, seed = 20261214 } = {}) {
  const clean = pairs.filter(
    (p) =>
      Number.isFinite(p.baseline) &&
      Number.isFinite(p.treatment) &&
      p.baseline > 0,
  );
  if (!clean.length) return { nPairs: 0, estimate: null, ci95: null };
  if (clean.length === 1) {
    return {
      nPairs: 1,
      estimate: reduction(clean[0].baseline, clean[0].treatment),
      ci95: null,
      note: "single pair: no bootstrap CI",
    };
  }
  const rand = mulberry32(seed);
  const estimates = [];
  for (let r = 0; r < resamples; r += 1) {
    let bSum = 0;
    let tSum = 0;
    for (let i = 0; i < clean.length; i += 1) {
      const picked = clean[Math.floor(rand() * clean.length)];
      bSum += picked.baseline;
      tSum += picked.treatment;
    }
    if (bSum > 0) estimates.push(1 - tSum / bSum);
  }
  estimates.sort((a, b) => a - b);
  const at = (q) => estimates[Math.min(estimates.length - 1, Math.max(0, Math.floor(q * estimates.length)))];
  const meanB = clean.reduce((a, p) => a + p.baseline, 0) / clean.length;
  const meanT = clean.reduce((a, p) => a + p.treatment, 0) / clean.length;
  return {
    nPairs: clean.length,
    estimate: reduction(meanB, meanT),
    ci95: [at(0.025), at(0.975)],
    resamples,
    seed,
  };
}
