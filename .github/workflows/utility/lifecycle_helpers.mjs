// Shared helpers for the daily/weekly lifecycle cron scripts:
//   - check_market_health.mjs
//   - check_extended_halts.mjs
//   - asset_status_report.mjs
//
// Consolidates what was previously duplicated across all three. Generation-time
// helpers (update_assetlist_state.mjs's getStateAsset, etc.) intentionally
// stay separate because they mutate during generation rather than reading a
// frozen frontend assetlist.

import * as fs from 'fs';

export const LOW_LIQUIDITY_USD = 5000;
export const LOW_VOLUME_24H_USD = 250;

// ── Numia ────────────────────────────────────────────────────────────────────

export const NUMIA_TOKENS_URL = 'https://public-osmosis-api.numia.xyz/tokens/v2/all';

/**
 * Fetch the Numia token list and build a Map keyed by denom. Each entry holds
 * { liquidity, volume24h, mcap, priced }; mcap is populated for callers that
 * need it (asset_status_report) and ignored by everyone else.
 *
 * `priced` is false when Numia returns `price: null` for the denom. Numia
 * prices a small minority of the denoms it lists and reports liquidity 0 and
 * volume 0 for the rest, so for an unpriced denom those zeroes are absent
 * coverage, not a measurement (see countsTowardRecovery).
 *
 * Pass { hardFail: true } when the script cannot meaningfully continue without
 * Numia data (check_market_health / check_extended_halts). Pass false to
 * degrade quietly to an empty map (asset_status_report,
 * where Numia data is informational).
 */
// A single slow Numia response used to fail the whole daily run. Timeouts,
// network errors, HTTP 5xx and 429 are retried after these delays before the
// hard-fail policy applies; other 4xx answers fail immediately.
const NUMIA_RETRY_DELAYS_MS = [5000, 15000];

export async function fetchNumia({ hardFail = true } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchNumiaOnce();
    } catch (err) {
      const retryable = !(err.status >= 400 && err.status < 500 && err.status !== 429);
      const delayMs = NUMIA_RETRY_DELAYS_MS[attempt];
      if (retryable && delayMs !== undefined) {
        console.warn(`${err.message}; retrying in ${delayMs / 1000}s (attempt ${attempt + 2} of ${NUMIA_RETRY_DELAYS_MS.length + 1})`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      if (!hardFail) return new Map();
      throw new Error(`${err.message} (hard-fail policy, ${attempt + 1} attempt(s))`);
    }
  }
}

async function fetchNumiaOnce() {
  const controller = new AbortController();
  const timeoutMs = 10000;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(NUMIA_TOKENS_URL, { signal: controller.signal });
    clearTimeout(timeoutId);
    if (!res.ok) {
      const error = new Error(`Numia returned HTTP ${res.status}`);
      error.status = res.status;
      throw error;
    }
    const data = await res.json();
    const byDenom = new Map();
    for (const t of data) {
      if (!t.denom) continue;
      byDenom.set(t.denom, {
        liquidity: Number(t.liquidity ?? 0),
        // Several plausible field names in Numia's history; default to 0.
        volume24h: Number(t.volume_24h ?? t.volume_24h_usd ?? t.volume24h ?? 0),
        mcap: Number(t.market_cap ?? 0),
        priced: t.price != null,
      });
    }
    return byDenom;
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.status) throw err;
    if (err.name === 'AbortError') {
      throw new Error(`Request to ${NUMIA_TOKENS_URL} timed out after ${timeoutMs / 1000}s`);
    }
    throw new Error(`Failed to fetch from ${NUMIA_TOKENS_URL}: ${err.message}`);
  }
}

// ── SQS alloy constituent map ────────────────────────────────────────────────

export const SQS_POOLS_URL = 'https://sqs.osmosis.zone/pools?filter%5Btype%5D=3';

// Unfiltered pools endpoint. Used to cross-check Numia's liquidity reading
// against on-chain pool value before clearing an extended deposit halt. The
// type=3 filter above is alloy-only and would miss the balancer/CL pools most
// thin assets actually sit in, so the liquidity cross-check needs every pool.
export const SQS_ALL_POOLS_URL = 'https://sqs.osmosis.zone/pools';

// Mainnet alloyed-transmuter contract code ids. Mirrors the frontend's
// getAlloyedPoolCodeIds(false) constant in packages/pools/src/pool-constants.ts.
// Update this set when a new alloyed-transmuter code id is instantiated on
// chain governance, and confirm the frontend is updated in lockstep.
export const ALLOYED_POOL_CODE_IDS = new Set([814, 867, 996]);

/**
 * Build a map from constituent denom -> alloy coinMinimalDenom by pulling
 * cosmwasm pool composition from SQS and intersecting it with the frontend
 * assetlist's alloyed assets. A constituent is included only if it currently
 * holds a positive balance in the alloy pool (whitelisted-but-empty
 * constituents are excluded; they aren't contributing volume).
 *
 * Returns an empty map on SQS error so callers degrade to self-only
 * evaluation. That fallback matches pre-alloy-awareness behaviour and is
 * safe in all three lifecycle scripts.
 */
export async function fetchAlloyConstituentMap(alloyedDenomSet) {
  const constituentToAlloy = new Map();
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(SQS_POOLS_URL, { signal: controller.signal });
    clearTimeout(timeoutId);
    if (!res.ok) {
      console.error(`SQS returned HTTP ${res.status}; alloy-volume inheritance disabled for this run`);
      return constituentToAlloy;
    }
    const body = await res.json();
    const pools = body?.data ?? [];
    for (const pool of pools) {
      const cm = pool?.chain_model ?? {};
      const codeId = Number(cm.code_id);
      if (!ALLOYED_POOL_CODE_IDS.has(codeId)) continue;
      const contractAddr = cm.contract_address;
      if (!contractAddr) continue;
      // The factory denom for an alloyed asset is
      // factory/<contract_address>/alloyed/<sub>, so a startsWith match on
      // factory/<contract_address>/ is sufficient and avoids parsing the
      // base64 instantiate_msg.
      const expectedPrefix = `factory/${contractAddr}/`;
      const alloyDenom = [...alloyedDenomSet].find((d) => d.startsWith(expectedPrefix));
      if (!alloyDenom) continue;
      for (const b of (pool?.balances ?? [])) {
        if (!b?.denom) continue;
        // First-write wins. A constituent in multiple alloys does not occur
        // in current Osmosis state; if it ever does, the first wins.
        if (!constituentToAlloy.has(b.denom)) {
          constituentToAlloy.set(b.denom, alloyDenom);
        }
      }
    }
  } catch (err) {
    console.error(`SQS fetch failed (${err.message}); alloy-volume inheritance disabled for this run`);
  }
  return constituentToAlloy;
}

/**
 * Resolve the market signal for an asset, taking max(self, alloy) when the
 * asset is currently a constituent of an alloyed transmuter pool. Variants
 * outside any alloy fall back to their own Numia row. Returns undefined when
 * neither side has data; callers treat that as "market missing".
 *
 * mcap is forwarded so asset_status_report's borderline detector can include
 * it; other callers can ignore the field.
 *
 * `priced` is false only when every row consulted is explicitly unpriced, so
 * a constituent whose alloy Numia does price keeps the priced-asset rules.
 * A row without the field counts as priced (the conservative reading).
 */
export function resolveMarket(numia, constituentToAlloy, coinMinimalDenom) {
  const self = numia.get(coinMinimalDenom);
  const alloyDenom = constituentToAlloy.get(coinMinimalDenom);
  const alloy = alloyDenom ? numia.get(alloyDenom) : undefined;
  if (!self && !alloy) return undefined;
  return {
    liquidity: Math.max(self?.liquidity ?? 0, alloy?.liquidity ?? 0),
    volume24h: Math.max(self?.volume24h ?? 0, alloy?.volume24h ?? 0),
    mcap: self?.mcap ?? alloy?.mcap ?? 0,
    priced: ![self, alloy].filter(Boolean).every((r) => r.priced === false),
  };
}

// ── SQS on-chain liquidity cross-check ───────────────────────────────────────

/**
 * Build a Map of coinMinimalDenom -> on-chain liquidity (USD), summed from the
 * whole-pool `liquidity_cap` of every pool the denom appears in. Pools whose
 * cap could not be computed (`liquidity_cap_error` set) are skipped, as are
 * non-positive caps.
 *
 * This is a deliberately coarse UPPER bound on a denom's real depth: it sums
 * whole-pool caps rather than the denom's share, so it can only overstate
 * liquidity. That bias is safe for its sole purpose — a floor cross-check on
 * the extended-halt clearing path (see canClearExtendedHalt). Overstating
 * makes the guard more willing to clear, never less, so a pass here is a
 * genuine "there is at least this much pooled value" signal.
 *
 * Pass the parsed SQS /pools body ({ data: [...] }). Returns an empty Map when
 * the body is missing or malformed; callers treat an absent denom as 0 and
 * fail closed.
 */
export function buildSqsLiquidityMap(sqsPoolsBody) {
  const byDenom = new Map();
  for (const pool of sqsPoolsBody?.data ?? []) {
    if (pool?.liquidity_cap_error) continue; // unreliable cap, skip
    const cap = Number(pool?.liquidity_cap ?? 0);
    if (!Number.isFinite(cap) || cap <= 0) continue;
    for (const b of pool?.balances ?? []) {
      if (!b?.denom) continue;
      byDenom.set(b.denom, (byDenom.get(b.denom) ?? 0) + cap);
    }
  }
  return byDenom;
}

/**
 * Fetch the unfiltered SQS pools list and reduce it to a per-denom liquidity
 * map via buildSqsLiquidityMap. Returns an empty Map on any error so callers
 * degrade to "no SQS confirmation" — which, on the clearing path, means the
 * halt stays (fail-closed). This matches the curator-funds-safety bias: a
 * flaky SQS run keeps deposits halted rather than reopening them on Numia
 * alone.
 */
export async function fetchSqsLiquidityMap() {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(SQS_ALL_POOLS_URL, { signal: controller.signal });
    clearTimeout(timeoutId);
    if (!res.ok) {
      console.error(`SQS returned HTTP ${res.status}; liquidity cross-check disabled (halts stay)`);
      return new Map();
    }
    const body = await res.json();
    return buildSqsLiquidityMap(body);
  } catch (err) {
    console.error(`SQS liquidity fetch failed (${err.message}); cross-check disabled (halts stay)`);
    return new Map();
  }
}

/**
 * Decide whether an extended-market deposit halt may be cleared this run.
 *
 * Two independent sources must BOTH agree the asset has recovered:
 *   1. Numia market signal "passing" (liquidity >= floor OR volume >= floor),
 *      the same condition the original single-source clear used.
 *   2. SQS on-chain liquidity >= the liquidity floor.
 *
 * Fail-closed: a missing Numia market (undefined) or a missing/zero SQS
 * liquidity reading both block the clear. This is the guard against the
 * failure mode where one source reports phantom liquidity for a denom that
 * has no real pool (e.g. Numia reporting stale ~$300k for an asset whose only
 * pool holds ~$22). Setting the halt is unaffected; this gates clearing only.
 *
 * Pure function (no I/O) so it is unit-testable with fixture inputs.
 */
export function canClearExtendedHalt({
  market,
  sqsLiquidity,
  lowLiquidityUsd,
  lowVolumeUsd,
}) {
  const numiaPassing =
    !!market &&
    (market.liquidity >= lowLiquidityUsd || market.volume24h >= lowVolumeUsd);
  const sqsConfirms = Number(sqsLiquidity ?? 0) >= lowLiquidityUsd;
  return numiaPassing && sqsConfirms;
}

/**
 * Decide whether one run counts toward the market-health RECOVERY streak.
 *
 * For a priced asset this is canClearExtendedHalt: both sources must pass.
 *
 * For an asset Numia does not price (`market.priced === false`), Numia's
 * liquidity/volume zeroes carry no information, so requiring Numia to pass
 * made recovery impossible however deep the asset's pools became. SQS is then
 * the only measurement and decides alone, which mirrors how such an asset is
 * flagged in the first place (isMarketGenuinelyFailing reduces to the SQS
 * reading when Numia reports zeroes). A market row without the `priced` field
 * keeps the two-source rule.
 *
 * SQS alone is a noisy upper bound (whole-pool caps, which move between runs),
 * so a single passing run must never clear anything for an unpriced asset.
 * It only advances the streak; check_market_health clears the flag and the
 * extended deposit halt together after the full consecutive-run window, and
 * any failing run resets it. canClearExtendedHalt, the single-run clear used
 * by check_extended_halts, deliberately stays two-source.
 *
 * Pure function (no I/O) so it is unit-testable with fixture inputs.
 */
export function countsTowardRecovery({
  market,
  sqsLiquidity,
  lowLiquidityUsd,
  lowVolumeUsd,
}) {
  if (market?.priced !== false) {
    return canClearExtendedHalt({ market, sqsLiquidity, lowLiquidityUsd, lowVolumeUsd });
  }
  const sqsReading = Number(sqsLiquidity ?? 0);
  return Number.isFinite(sqsReading) && sqsReading >= lowLiquidityUsd;
}

/**
 * Decide whether a market signal is a trustworthy "this asset is illiquid"
 * reading, or merely an absence of Numia price coverage.
 *
 * Numia prices only a small subset of the denoms it lists (151 of 2891 as of
 * 2026-07-28). For every other token it returns `price: null`, and a null
 * price forces `liquidity: 0` and `volume_24h: 0`. Those zeroes are
 * indistinguishable from a genuinely dead market by value alone, so the
 * failing condition (`liquidity < floor && volume < floor`) is satisfied by
 * missing data. NTRN is the canonical example: `price: null`, liquidity 0,
 * yet 20 live Osmosis pools.
 *
 * SQS is therefore consulted as the second source before any *negative*
 * conclusion is drawn, mirroring canClearExtendedHalt's cross-source contract
 * on the positive side. SQS liquidity is the whole-pool `liquidity_cap` sum
 * from buildSqsLiquidityMap: a deliberate upper bound, which is the correct
 * bias here — overstating depth makes this guard more willing to spare an
 * asset, never more willing to halt one.
 *
 * Returns true only when BOTH sources agree the asset is illiquid, so a halt
 * or unstable flag rests on measurement rather than on absent coverage.
 *
 * Absent vs unavailable — the two cases must not be conflated:
 *
 *   • Denom missing from a POPULATED map: a real observation. The denom is in
 *     no pool with a usable liquidity cap, which is the strongest evidence of
 *     illiquidity there is, so it counts as agreement. Treating it as "no
 *     opinion" would make the most obviously dead assets (listed, but in zero
 *     pools) permanently un-haltable.
 *   • Map EMPTY because the SQS fetch failed: no opinion at all. Callers must
 *     detect this and skip the check entirely — see `sqsAvailable` at the call
 *     sites. This function cannot distinguish it from a per-denom miss, which
 *     is exactly why that caller-side gate exists.
 *
 * A non-finite value (NaN from a malformed payload) is never agreement: bad
 * data must not drive a mutation.
 *
 * Pure function (no I/O) so it is unit-testable with fixture inputs.
 */
export function isMarketGenuinelyFailing({
  market,
  sqsLiquidity,
  lowLiquidityUsd,
  lowVolumeUsd,
}) {
  const numiaFailing =
    !!market &&
    market.liquidity < lowLiquidityUsd &&
    market.volume24h < lowVolumeUsd;
  // undefined/null → 0: "in no pool" is a measurement, not missing data.
  // A non-finite reading is discarded rather than coerced.
  const sqsReading = Number(sqsLiquidity ?? 0);
  const sqsAgrees = Number.isFinite(sqsReading) && sqsReading < lowLiquidityUsd;
  return numiaFailing && sqsAgrees;
}

// ── IBC recovery ─────────────────────────────────────────────────────────────

// How long a recovered IBC route must stay functional before its
// ibc_client unstable flag is cleared.
export const IBC_UNSTABLE_CLEAR_AFTER_MS = 60 * 24 * 60 * 60 * 1000;

/**
 * Decide whether an asset whose IBC route has recovered can drop its
 * `ibc_client` unstable flag. check_ibc_clients.mjs keeps the flag on through
 * recovery so check_extended_halts.mjs's 60-day clock stays armed; this is the
 * exit once the route has stayed up long enough.
 *
 * Every condition must hold:
 *   1. The flag is set with reason `ibc_client`. `market` belongs to
 *      check_market_health.mjs, `manual` to the curator.
 *   2. No curator tooltip (the shared automation lock).
 *   3. No deposit or withdrawal halt of any reason remains. A leftover halt
 *      means some other owner still considers the asset impaired.
 *   4. lastRecoveryDate is at least IBC_UNSTABLE_CLEAR_AFTER_MS old. Any
 *      bridge-down reading deletes lastRecoveryDate (applyDowntimeDateRule),
 *      so its presence means the route has been up continuously since then.
 *
 * Pure function (no I/O) so it is unit-testable with fixture inputs.
 */
export function canClearRecoveredIbcUnstable({ zoneAsset, stateAsset, nowMs }) {
  if (zoneAsset?.osmosis_unstable !== true) return false;
  if (zoneAsset.osmosis_unstable_reason !== 'ibc_client') return false;
  if (zoneAsset.tooltip_message) return false;
  if (zoneAsset.osmosis_halt_deposits === true) return false;
  if (zoneAsset.osmosis_halt_withdrawals === true) return false;
  const recoveredAt = Date.parse(stateAsset?.lastRecoveryDate ?? '');
  if (!Number.isFinite(recoveredAt)) return false;
  return nowMs - recoveredAt >= IBC_UNSTABLE_CLEAR_AFTER_MS;
}

// ── Misc ─────────────────────────────────────────────────────────────────────

export function loadJSON(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw err;
  }
}

/**
 * Write via a temp file and rename, so a concurrent reader never sees a
 * half-written file. Endpoint validation runs in the background alongside the
 * lifecycle steps and reads zone_assets, zone_chains and state.json.
 */
export function writeFileAtomic(p, content) {
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, p);
}

// state.json keys owned by endpoint validation (validateEndpoints.mjs).
export const VALIDATION_STATE_KEYS = ['chains', 'lastValidationRun'];

const STATE_LOCK_TIMEOUT_MS = 120000;
const STATE_LOCK_POLL_MS = 50;

/**
 * Run fn while holding an exclusive lock on statePath, so one process's
 * read-merge-write can't interleave with another's (each would otherwise
 * re-read, then rename over the other's update). mkdir is atomic across
 * processes, and only the process that created the lock removes it.
 *
 * The lock is held only for a synchronous read and write, so one still held
 * after STATE_LOCK_TIMEOUT_MS means a writer died mid-write. That throws and
 * fails the step rather than taking the lock over: every takeover rule
 * (owner liveness, lock age) leaves a window where two writers both proceed.
 */
export function withStateLock(statePath, fn) {
  const lockDir = `${statePath}.lock`;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() > deadline) {
        let owner = 'unknown';
        try { owner = fs.readFileSync(`${lockDir}/owner`, 'utf8'); } catch { /* no owner file */ }
        throw new Error(
          `Timed out after ${STATE_LOCK_TIMEOUT_MS / 1000}s waiting for ${lockDir} (held by pid ${owner}). ` +
          'A writer probably died mid-write; check state.json, then remove the lock directory.'
        );
      }
      Atomics.wait(sleeper, 0, 0, STATE_LOCK_POLL_MS);
    }
  }
  try {
    // Only used in the timeout message above.
    fs.writeFileSync(`${lockDir}/owner`, String(process.pid));
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

/**
 * Write state.json from a lifecycle script, keeping whatever endpoint
 * validation has written to its own keys since this script loaded the file.
 * Validation runs concurrently and writes only VALIDATION_STATE_KEYS, so
 * writing the in-memory copy whole would discard that run's results.
 */
export function writeLifecycleState(statePath, state) {
  withStateLock(statePath, () => {
    const current = loadJSON(statePath, {});
    const merged = { ...state };
    for (const key of VALIDATION_STATE_KEYS) {
      if (key in current) merged[key] = current[key];
    }
    writeFileAtomic(statePath, JSON.stringify(merged, null, 2) + '\n');
  });
}

// ── State helpers (cron-lifecycle semantics) ────────────────────────────────

/**
 * Read-only state lookup. Returns undefined when no entry exists. Callers that
 * only read date/streak fields should use this so the iteration doesn't
 * pollute state.assets with empty {base_denom} placeholders.
 */
export function findStateAsset(state, baseDenom) {
  return state.assets?.find((a) => a.base_denom === baseDenom);
}

/**
 * Create-if-missing state lookup, called only at the exact line that writes
 * a real value (lastDowntimeDate, marketHealthStreak, etc.). Pair with
 * findStateAsset to keep state.json stable across no-op runs.
 */
export function materialiseStateAsset(state, baseDenom) {
  let s = findStateAsset(state, baseDenom);
  if (!s) {
    s = { base_denom: baseDenom };
    if (!state.assets) state.assets = [];
    state.assets.push(s);
  }
  return s;
}

/**
 * Halt coverage of each chain's listed assets, shared by the endpoint
 * validation report and the dead-chain report so both describe a down chain's
 * exposure the same way. Returns the per-chain counts plus two renderers: a
 * short coverage label and a per-asset status cell (one asset per line).
 */
export function buildHaltCoverage(zoneAssets) {
  // Summarize halt coverage per chain: how many of its assets are unstable and
  // how many have deposits halted. An asset is attributed to a chain if either
  // its listed chain_name OR its canonical.chain_name matches, so a token routed
  // via the failed chain but listed under an intermediary (e.g. milkINIT listed
  // under initia with canonical.chain_name "moo") still counts toward that
  // chain's coverage. Counted once per chain even if both keys point at it.
  const haltCoverageByChain = {};
  const bumpCoverage = (c, asset) => {
    if (!haltCoverageByChain[c]) {
      haltCoverageByChain[c] = {
        total: 0, unstable: 0, depositsHalted: 0, haltedBothDirections: 0,
        assets: []
      };
    }
    haltCoverageByChain[c].total += 1;
    if (asset.osmosis_unstable) { haltCoverageByChain[c].unstable += 1; }
    if (asset.osmosis_halt_deposits) { haltCoverageByChain[c].depositsHalted += 1; }
    if (asset.osmosis_halt_deposits && asset.osmosis_halt_withdrawals) {
      haltCoverageByChain[c].haltedBothDirections += 1;
    }
    haltCoverageByChain[c].assets.push(asset);
  };
  zoneAssets.forEach(asset => {
    const chains = new Set();
    if (asset.chain_name) { chains.add(asset.chain_name); }
    if (asset.canonical?.chain_name) { chains.add(asset.canonical.chain_name); }
    chains.forEach(c => bumpCoverage(c, asset));
  });

  // Render the per-asset status breakdown for a chain as one Markdown cell, one
  // asset per line (joined with <br> since a literal newline would break the
  // table row). Each line is "<symbol> — <status>", where status reflects the
  // strongest halt flag set on that asset and its reason. This replaces the old
  // aggregate-count cell so a reviewer can see exactly which assets are still
  // exposed on an unreachable chain without the table ballooning into one row
  // per asset. Asset identity prefers the human label parsed from _comment
  // (e.g. "Evmos $EVMOS" -> "EVMOS"), falling back to base_denom.
  const getAssetSymbol = (asset) => {
    const ticker = asset._comment?.match(/\$([A-Za-z0-9.\-]+)/)?.[1];
    return ticker || asset.base_denom || '(unknown)';
  };
  const getAssetStatusLine = (asset) => {
    const reason = (r) => (r ? ` (${r})` : '');
    let status;
    if (asset.osmosis_halt_deposits && asset.osmosis_halt_withdrawals) {
      status = `🛑 deposits + withdrawals halted${reason(asset.osmosis_deposit_halt_reason || asset.osmosis_withdrawal_halt_reason)}`;
    } else if (asset.osmosis_halt_deposits) {
      status = `🛑 deposits halted${reason(asset.osmosis_deposit_halt_reason)}`;
    } else if (asset.osmosis_halt_withdrawals) {
      status = `🛑 withdrawals halted${reason(asset.osmosis_withdrawal_halt_reason)}`;
    } else if (asset.osmosis_unstable) {
      status = `⚠️ unstable${reason(asset.osmosis_unstable_reason)}`;
    } else {
      status = '❗ not covered';
    }
    return `${getAssetSymbol(asset)} — ${status}`;
  };
  const getAssetBreakdownCell = (chain_name) => {
    const cov = haltCoverageByChain[chain_name];
    if (!cov || cov.assets.length === 0) { return '— no listed assets'; }
    return cov.assets.map(getAssetStatusLine).join('<br>');
  };

  // Render a short coverage label for a chain's assets. An asset counts as
  // "covered" only if it is deposit-halted or flagged unstable. osmosis_disabled
  // is intentionally ignored here: it only marks a non-native deposit/withdrawal
  // flow (a UX router flag), not a kill switch, so it says nothing about whether
  // deposits/withdrawals are actually halted. The actionable case is a
  // connectivity-failing chain with one or more assets that are neither
  // deposit-halted nor unstable.
  const getHaltCoverageLabel = (chain_name) => {
    const cov = haltCoverageByChain[chain_name];
    if (!cov || cov.total === 0) { return '— no listed assets'; }
    if (cov.depositsHalted >= cov.total) { return `🛑 deposits halted (${cov.depositsHalted}/${cov.total})`; }
    if (cov.unstable >= cov.total) { return `⚠️ unstable (${cov.unstable}/${cov.total})`; }
    if (cov.depositsHalted > 0 || cov.unstable > 0) {
      return `🟠 partial (${cov.unstable}/${cov.total} unstable, ${cov.depositsHalted}/${cov.total} dep-halted)`;
    }
    return `❗ not covered (0/${cov.total})`;
  };
  // Covered = every listed asset has deposits halted, the bar the endpoint
  // report's "already covered" action uses. A chain with no listed assets has
  // no exposure, so it counts as covered.
  const isCovered = (chain_name) => {
    const cov = haltCoverageByChain[chain_name];
    return !cov || cov.total === 0 || cov.depositsHalted >= cov.total;
  };
  return {
    byChain: haltCoverageByChain,
    label: getHaltCoverageLabel,
    breakdown: getAssetBreakdownCell,
    isCovered,
  };
}
