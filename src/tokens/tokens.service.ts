import { Injectable } from '@nestjs/common';
import { PgService } from '../db/pg.service';

/** Utility types */
type SortKey = 'mcap' | 'created' | 'vol' | 'tx' | 'price' | 'traders' | 'fdv';
type Dir = 'asc' | 'desc';

@Injectable()
export class TokensService {
  constructor(private readonly pg: PgService) {}

  /* --------------------- shared helpers --------------------- */

  private toNum = (x: any) => (x == null ? null : Number(x));
  private disp = (base: any, exp: number | null | undefined) =>
    base == null ? null : Number(base) / 10 ** (exp || 0);

  private async getZigUsd(): Promise<number> {
    const r = await this.pg.query<{ zig_usd: string }>(
      `SELECT zig_usd FROM exchange_rates ORDER BY ts DESC LIMIT 1`,
    );
    return r.rows[0]?.zig_usd ? Number(r.rows[0].zig_usd) : 0;
  }

  private async resolveTokenId(
    idOrDenomOrSymbol: string,
  ): Promise<{ token_id: number; denom: string; symbol: string | null; name: string | null } | null> {
    const sql = `
      WITH inp AS (SELECT $1::text AS q)
      SELECT token_id, denom, symbol, name
      FROM tokens t
      WHERE t.denom = (SELECT q FROM inp)
         OR t.symbol = (SELECT q FROM inp)
         OR lower(t.symbol) = lower((SELECT q FROM inp))
         OR t.token_id::text = (SELECT q FROM inp)
      ORDER BY
        CASE WHEN t.denom = (SELECT q FROM inp) THEN 0 ELSE 1 END,
        CASE WHEN lower(t.symbol) = lower((SELECT q FROM inp)) THEN 0 ELSE 1 END,
        t.token_id DESC
      LIMIT 1`;
    const r = await this.pg.query<{
      token_id: number; denom: string; symbol: string | null; name: string | null;
    }>(sql, [idOrDenomOrSymbol]);
    return r.rows[0] ?? null;
  }

  /* ---------- /swap parity helpers: fee, XYK sim, pool pick ---------- */

  private pairFee(pairType?: string | null) {
    if (!pairType) return 0.003;
    const t = String(pairType).toLowerCase();
    if (t === 'xyk') return 0.0001;
    if (t === 'concentrated') return 0.01;
    const m = t.match(/xyk[_-](\d+)/);
    if (m) {
      const bps = Number(m[1]);
      if (Number.isFinite(bps)) return bps / 10_000;
    }
    return 0.003;
  }

  private simulateXYK(opts: { fromIsZig: boolean; amountIn: number; Rz: number; Rt: number; fee: number }) {
    const { fromIsZig, amountIn, Rz, Rt, fee } = opts;
    if (!(Rz > 0 && Rt > 0) || !(amountIn > 0)) return { out: 0, price: 0, impact: 0 };
    const mid = Rz / Rt;
    const xin = amountIn * (1 - fee);
    if (fromIsZig) {
      const outToken = (xin * Rt) / (Rz + xin);
      const effZigPerToken = amountIn / Math.max(outToken, 1e-18);
      const impact = mid > 0 ? effZigPerToken / mid - 1 : 0;
      return { out: outToken, price: effZigPerToken, impact };
    } else {
      const outZig = (xin * Rz) / (Rt + xin);
      const effZigPerToken = outZig / amountIn;
      const impact = mid > 0 ? mid / Math.max(effZigPerToken, 1e-18) - 1 : 0;
      return { out: outZig, price: effZigPerToken, impact };
    }
  }

  private async loadUzigPoolsForToken(
    tokenId: number,
  ): Promise<
    Array<{
      poolId: number;
      pairContract: string;
      pairType: string | null;
      priceInZig: number;
      tokenReserve: number;
      zigReserve: number;
      tvlZig: number;
    }>
  > {
    const { rows } = await this.pg.query<{
      pool_id: number;
      pair_contract: string;
      pair_type: string | null;
      price_in_zig: string | null;
      res_base_base: string | null;
      res_quote_base: string | null;
      base_exp: number | null;
      quote_exp: number | null;
      tvl_zig: string | null;
    }>(
      `
      SELECT
        p.pool_id,
        p.pair_contract,
        p.pair_type,
        pr.price_in_zig,
        ps.reserve_base_base   AS res_base_base,
        ps.reserve_quote_base  AS res_quote_base,
        tb.exponent            AS base_exp,
        tq.exponent            AS quote_exp,
        COALESCE(pm.tvl_zig,0) AS tvl_zig
      FROM pools p
      JOIN tokens tb           ON tb.token_id = p.base_token_id
      JOIN tokens tq           ON tq.token_id = p.quote_token_id
      LEFT JOIN pool_state ps  ON ps.pool_id = p.pool_id
      LEFT JOIN pool_matrix pm ON pm.pool_id = p.pool_id AND pm.bucket = '24h'
      LEFT JOIN LATERAL (
        SELECT price_in_zig
          FROM prices
         WHERE pool_id = p.pool_id
           AND token_id = p.base_token_id
         ORDER BY updated_at DESC
         LIMIT 1
      ) pr ON TRUE
      WHERE p.is_uzig_quote = TRUE
        AND p.base_token_id = $1
    `,
      [tokenId],
    );

    return rows.map((r) => {
      const Rt = Number(r.res_base_base ?? 0) / 10 ** Number(r.base_exp ?? 0);
      const Rz = Number(r.res_quote_base ?? 0) / 10 ** Number(r.quote_exp ?? 0);
      return {
        poolId: r.pool_id,
        pairContract: r.pair_contract,
        pairType: r.pair_type,
        priceInZig: Number(r.price_in_zig ?? 0),
        tokenReserve: Rt,
        zigReserve: Rz,
        tvlZig: Number(r.tvl_zig ?? 0),
      };
    });
  }

  private defaultAmount(side: 'buy' | 'sell', ctx: { zigUsd: number; pools: { priceInZig: number }[] }) {
    const targetUsd = 100;
    const zigAmt = targetUsd / Math.max(ctx.zigUsd, 1e-9);
    if (side === 'buy') return zigAmt;
    const avgMid = ctx.pools.length
      ? ctx.pools.reduce((s, p) => s + (p.priceInZig || 0), 0) / ctx.pools.length
      : 1;
    return zigAmt / Math.max(avgMid, 1e-12);
  }

  private pickBySimulation(
    pools: Awaited<ReturnType<typeof this.loadUzigPoolsForToken>>,
    opts: { fromIsZig: boolean; amountIn: number },
  ) {
    let best: any = null;
    for (const p of pools) {
      const fee = this.pairFee(p.pairType || undefined);
      const hasRes = p.zigReserve > 0 && p.tokenReserve > 0;
      const sim = hasRes
        ? this.simulateXYK({ fromIsZig: opts.fromIsZig, amountIn: opts.amountIn, Rz: p.zigReserve, Rt: p.tokenReserve, fee })
        : null;
      const score = sim ? sim.out : 0;
      const cand = { ...p, fee, sim, score };
      if (!best || cand.score > best.score) best = cand;
    }
    return best;
  }

  private async bestBuyPool(tokenId: number, o: { amountIn?: number; minTvlZig?: number; zigUsd: number }) {
    const pools = await this.loadUzigPoolsForToken(tokenId);
    const filtered = (o.minTvlZig ?? 0) > 0 ? pools.filter((p) => p.tvlZig >= (o.minTvlZig ?? 0)) : pools;
    if (!filtered.length) return null;
    const amt = Number.isFinite(o.amountIn) ? Number(o.amountIn) : this.defaultAmount('buy', { zigUsd: o.zigUsd, pools: filtered });
    const pick = this.pickBySimulation(filtered, { fromIsZig: true, amountIn: amt });
    return pick ? { ...pick, amtUsed: amt } : null;
  }

  private async bestSellPool(tokenId: number, o: { amountIn?: number; minTvlZig?: number; zigUsd: number }) {
    const pools = await this.loadUzigPoolsForToken(tokenId);
    const filtered = (o.minTvlZig ?? 0) > 0 ? pools.filter((p) => p.tvlZig >= (o.minTvlZig ?? 0)) : pools;
    if (!filtered.length) return null;
    const amt = Number.isFinite(o.amountIn) ? Number(o.amountIn) : this.defaultAmount('sell', { zigUsd: o.zigUsd, pools: filtered });
    const pick = this.pickBySimulation(filtered, { fromIsZig: false, amountIn: amt });
    return pick ? { ...pick, amtUsed: amt } : null;
  }

  private async changePctForMinutes(poolId: number, minutes: number): Promise<number | null> {
    const r = await this.pg.query<{ pct: number }>(
      `
      WITH p AS (
        SELECT close AS now_close
        FROM ohlcv_1m
        WHERE pool_id=$1
        ORDER BY bucket_start DESC
        LIMIT 1
      ),
      q AS (
        SELECT close AS past_close
        FROM ohlcv_1m
        WHERE pool_id=$1 AND bucket_start <= now() - ($2 || ' minutes')::interval
        ORDER BY bucket_start DESC
        LIMIT 1
      )
      SELECT CASE
               WHEN p.now_close IS NOT NULL AND q.past_close IS NOT NULL AND q.past_close <> 0
                 THEN ((p.now_close - q.past_close) / q.past_close) * 100.0
               ELSE NULL
             END AS pct
      FROM p, q
    `,
      [poolId, minutes],
    );
    return r.rows[0]?.pct != null ? Number(r.rows[0].pct) : null;
  }

  /** NEW: compute 30m/1h/4h/24h changes in one shot (used by getOne) */
  private async changePctMulti(
    poolId: number,
  ): Promise<{ m30: number | null; h1: number | null; h4: number | null; d1: number | null }> {
    const r = await this.pg.query<{ m30: number | null; h1: number | null; h4: number | null; d1: number | null }>(
      `
      WITH latest AS (
        SELECT close AS now_close
        FROM ohlcv_1m
        WHERE pool_id=$1
        ORDER BY bucket_start DESC
        LIMIT 1
      ),
      past AS (
        SELECT
          MAX(close) FILTER (WHERE bucket_start <= now() - INTERVAL '30 minutes')   AS m30,
          MAX(close) FILTER (WHERE bucket_start <= now() - INTERVAL '60 minutes')   AS h1,
          MAX(close) FILTER (WHERE bucket_start <= now() - INTERVAL '240 minutes')  AS h4,
          MAX(close) FILTER (WHERE bucket_start <= now() - INTERVAL '1440 minutes') AS d1
        FROM ohlcv_1m
        WHERE pool_id=$1
      )
      SELECT
        CASE WHEN p.m30 IS NOT NULL AND l.now_close IS NOT NULL AND p.m30<>0 THEN ((l.now_close - p.m30)/p.m30)*100 ELSE NULL END AS m30,
        CASE WHEN p.h1  IS NOT NULL AND l.now_close IS NOT NULL AND p.h1 <>0 THEN ((l.now_close - p.h1 )/p.h1 )*100 ELSE NULL END AS h1,
        CASE WHEN p.h4  IS NOT NULL AND l.now_close IS NOT NULL AND p.h4 <>0 THEN ((l.now_close - p.h4 )/p.h4 )*100 ELSE NULL END AS h4,
        CASE WHEN p.d1  IS NOT NULL AND l.now_close IS NOT NULL AND p.d1 <>0 THEN ((l.now_close - p.d1 )/p.d1 )*100 ELSE NULL END AS d1
      FROM latest l, past p
      `,
      [poolId],
    );
    const row = r.rows[0] || {};
    return { m30: row.m30 ?? null, h1: row.h1 ?? null, h4: row.h4 ?? null, d1: row.d1 ?? null };
  }

  /* --------------------- endpoints --------------------- */

  /** OPTIMIZED: setwise best+change, optional bulk reserves for includeBest */
  async listTokens(opts: {
    search?: string;
    sort: SortKey;
    dir: Dir;
    priceSource: 'best' | 'all';
    bucket: string;
    includeChange: boolean;
    limit: number;
    offset: number;
    includeBest?: boolean;
    minBestTvl?: number;
    amt?: number;
  }) {
    const { bucket, sort, dir, limit, offset, includeChange, includeBest, minBestTvl = 0, amt } = opts;
    const zigUsd = await this.getZigUsd();

    const rows = await this.pg.query<{
      token_id: number;
      denom: string;
      symbol: string | null;
      name: string | null;
      image_uri: string | null;
      created_at: string;
      price_in_zig: string | null;
      mcap_zig: string | null;
      fdv_zig: string | null;
      holders: string | null;
      vol_zig: string | null;
      tx: string | null;
      total: string;
    }>(
      `
      WITH agg AS (
        SELECT p.base_token_id AS token_id,
               SUM(pm.vol_buy_zig + pm.vol_sell_zig) AS vol_zig,
               SUM(pm.tx_buy + pm.tx_sell) AS tx
        FROM pool_matrix pm
        JOIN pools p ON p.pool_id=pm.pool_id
        WHERE pm.bucket=$1
        GROUP BY p.base_token_id
      ),
      base AS (
        SELECT t.token_id, t.denom, t.symbol, t.name, t.image_uri, t.created_at,
               tm.price_in_zig, tm.mcap_zig, tm.fdv_zig, tm.holders,
               a.vol_zig, a.tx
        FROM tokens t
        LEFT JOIN token_matrix tm ON tm.token_id=t.token_id AND tm.bucket=$1
        LEFT JOIN agg a ON a.token_id=t.token_id
      ),
      ranked AS (
        SELECT b.*, COUNT(*) OVER() AS total
        FROM base b
      )
      SELECT * FROM ranked
      ORDER BY
        ${
          sort === 'created'
            ? `created_at ${dir.toUpperCase()}`
            : sort === 'vol'
            ? `COALESCE(vol_zig,0) ${dir.toUpperCase()}`
            : sort === 'tx'
            ? `COALESCE(tx,0) ${dir.toUpperCase()}`
            : sort === 'price'
            ? `COALESCE(price_in_zig,0) ${dir.toUpperCase()}`
            : sort === 'traders'
            ? `COALESCE(holders,0) ${dir.toUpperCase()}`
            : sort === 'fdv'
            ? `COALESCE(fdv_zig,0) ${dir.toUpperCase()}`
            : `COALESCE(mcap_zig,0) ${dir.toUpperCase()}`
        }
      LIMIT $2 OFFSET $3
    `,
      [bucket, limit, offset],
    );

    const tokenIds = rows.rows.map((r) => r.token_id);
    const changeMap = new Map<number, number | null>();
    const bestMeta = new Map<number, { pool_id: number; pair_contract: string; pair_type: string | null }>();
    let shapedBest: Map<number, any> | undefined;

    if (tokenIds.length && (includeChange || includeBest)) {
      // One setwise pass: best pool by 24h TVL + 24h change
      const bestAndChange = await this.pg.query<{
        token_id: number;
        pool_id: number;
        pair_contract: string;
        pair_type: string | null;
        pct_24h: number | null;
      }>(
        `
        WITH best AS (
          SELECT
            p.base_token_id AS token_id,
            p.pool_id,
            p.pair_contract,
            p.pair_type,
            ROW_NUMBER() OVER (
              PARTITION BY p.base_token_id
              ORDER BY COALESCE(pm.tvl_zig,0) DESC NULLS LAST
            ) AS rn
          FROM pools p
          LEFT JOIN pool_matrix pm ON pm.pool_id = p.pool_id AND pm.bucket = '24h'
          WHERE p.is_uzig_quote = TRUE
            AND p.base_token_id = ANY($1)
        ),
        picked AS (
          SELECT token_id, pool_id, pair_contract, pair_type
          FROM best WHERE rn=1
        ),
        -- latest close per pool
        last_now AS (
          SELECT DISTINCT ON (o.pool_id)
                 o.pool_id,
                 o.close AS now_close
          FROM ohlcv_1m o
          JOIN picked b ON b.pool_id = o.pool_id
          ORDER BY o.pool_id, o.bucket_start DESC
        ),
        -- close from ~24h ago (latest <= now - 1440 minutes)
        last_past AS (
          SELECT DISTINCT ON (o.pool_id)
                 o.pool_id,
                 o.close AS past_close
          FROM ohlcv_1m o
          JOIN picked b ON b.pool_id = o.pool_id
          WHERE o.bucket_start <= now() - INTERVAL '1440 minutes'
          ORDER BY o.pool_id, o.bucket_start DESC
        )
        SELECT
          p.token_id,
          p.pool_id,
          p.pair_contract,
          p.pair_type,
          CASE
            WHEN lp.past_close IS NOT NULL AND lp.past_close <> 0
              THEN ((ln.now_close - lp.past_close) / lp.past_close) * 100
            ELSE NULL
          END AS pct_24h
        FROM picked p
        LEFT JOIN last_now ln ON ln.pool_id = p.pool_id
        LEFT JOIN last_past lp ON lp.pool_id = p.pool_id
        `,
        [tokenIds],
      );

      for (const r of bestAndChange.rows) {
        bestMeta.set(r.token_id, {
          pool_id: r.pool_id,
          pair_contract: r.pair_contract,
          pair_type: r.pair_type,
        });
        changeMap.set(r.token_id, r.pct_24h == null ? null : Number(r.pct_24h));
      }

      if (includeBest && bestMeta.size) {
        const poolIds = Array.from(bestMeta.values()).map((v) => v.pool_id);
        if (poolIds.length) {
          const det = await this.pg.query<{
            pool_id: number;
            pair_contract: string;
            pair_type: string | null;
            res_base_base: string | null;
            res_quote_base: string | null;
            base_exp: number | null;
            quote_exp: number | null;
            price_in_zig: string | null;
            tvl_zig: string | null;
          }>(
            `
            SELECT
              p.pool_id,
              p.pair_contract,
              p.pair_type,
              ps.reserve_base_base AS res_base_base,
              ps.reserve_quote_base AS res_quote_base,
              tb.exponent AS base_exp,
              tq.exponent AS quote_exp,
              (
                SELECT price_in_zig
                FROM prices pr
                WHERE pr.pool_id = p.pool_id AND pr.token_id = p.base_token_id
                ORDER BY pr.updated_at DESC
                LIMIT 1
              ) AS price_in_zig,
              COALESCE(pm.tvl_zig, 0) AS tvl_zig
            FROM pools p
            LEFT JOIN pool_state ps ON ps.pool_id=p.pool_id
            JOIN tokens tb ON tb.token_id=p.base_token_id
            JOIN tokens tq ON tq.token_id=p.quote_token_id
            LEFT JOIN pool_matrix pm ON pm.pool_id=p.pool_id AND pm.bucket='24h'
            WHERE p.pool_id = ANY($1)
            `,
            [poolIds],
          );
          shapedBest = new Map<number, any>();
          for (const r of det.rows) {
            const Rt = Number(r.res_base_base ?? 0) / 10 ** Number(r.base_exp ?? 0);
            const Rz = Number(r.res_quote_base ?? 0) / 10 ** Number(r.quote_exp ?? 0);
            const mid = Number(r.price_in_zig ?? 0);
            const fee = this.pairFee(r.pair_type || undefined);
            // tiny simulated sell to fill sim block roughly
            const amtZig = 100 / Math.max(zigUsd, 1e-9);
            const sim =
              Rz > 0 && Rt > 0 && mid > 0
                ? this.simulateXYK({
                    fromIsZig: false,
                    amountIn: amtZig / mid,
                    Rz,
                    Rt,
                    fee,
                  })
                : null;
            shapedBest.set(r.pool_id, {
              poolId: String(r.pool_id),
              pairContract: r.pair_contract,
              pairType: r.pair_type,
              fee,
              priceNativeMid: mid,
              tvlNative: Number(r.tvl_zig || 0),
              reserves: { zig: Rz, token: Rt },
              sim,
              amtUsed: amt,
            });
          }
        }
      }
    }

    const data = rows.rows.map((r) => {
      const priceN = this.toNum(r.price_in_zig);
      const mcapN = this.toNum(r.mcap_zig);
      const fdvN = this.toNum(r.fdv_zig);
      const volN = this.toNum(r.vol_zig) || 0;

      const base: any = {
        tokenId: r.token_id,
        denom: r.denom,
        symbol: r.symbol,
        name: r.name,
        imageUri: r.image_uri,
        createdAt: r.created_at,
        priceNative: priceN,
        priceUsd: priceN != null ? priceN * zigUsd : null,
        mcapNative: mcapN,
        mcapUsd: mcapN != null ? mcapN * zigUsd : null,
        fdvNative: fdvN,
        fdvUsd: fdvN != null ? fdvN * zigUsd : null,
        holders: this.toNum(r.holders) || 0,
        volNative: volN,
        volUsd: volN * zigUsd,
        tx: this.toNum(r.tx) || 0,
      };

      if (includeChange) base.change24hPct = changeMap.get(r.token_id) ?? null;

      if (includeBest) {
        const meta = bestMeta.get(r.token_id) || null;
        if (meta) {
          const det = shapedBest?.get(meta.pool_id);
          base.bestPool = det
            ? det
            : {
                poolId: String(meta.pool_id),
                pairContract: meta.pair_contract,
                pairType: meta.pair_type,
              };
        } else {
          base.bestPool = null;
        }
      }
      return base;
    });

    const total = rows.rows[0]?.total ? Number(rows.rows[0].total) : 0;
    return {
      success: true,
      data,
      meta: { bucket, sort, dir, limit, offset, total, includeBest: includeBest ? 1 : 0 },
    };
  }

  async gainersOrLosers(
    board: 'gainers' | 'losers',
    _priceSource: 'best' | 'all',
    bucket: string,
    limit: number,
    offset: number,
    minBestTvl = 0,
    amt?: number,
  ) {
    const zigUsd = await this.getZigUsd();
    const FETCH_LIMIT = 1000;

    const rows = await this.pg.query<{
      token_id: number;
      denom: string;
      symbol: string | null;
      name: string | null;
      image_uri: string | null;
      created_at: string;
      price_in_zig: string | null;
      mcap_zig: string | null;
      fdv_zig: string | null;
      holders: string | null;
      vol_zig: string | null;
      tx: string | null;
    }>(
      `
      WITH agg AS (
        SELECT p.base_token_id AS token_id,
               SUM(pm.vol_buy_zig + pm.vol_sell_zig) AS vol_zig,
               SUM(pm.tx_buy + pm.tx_sell) AS tx
        FROM pool_matrix pm
        JOIN pools p ON p.pool_id=pm.pool_id
        WHERE pm.bucket=$1
        GROUP BY p.base_token_id
      ),
      base AS (
        SELECT t.token_id, t.denom, t.symbol, t.name, t.image_uri, t.created_at,
               tm.price_in_zig, tm.mcap_zig, tm.fdv_zig, tm.holders,
               a.vol_zig, a.tx
        FROM tokens t
        LEFT JOIN token_matrix tm ON tm.token_id=t.token_id AND tm.bucket=$1
        LEFT JOIN agg a ON a.token_id=t.token_id
      )
      SELECT * FROM base
      LIMIT $2 OFFSET 0
    `,
      [bucket, FETCH_LIMIT],
    );

    const changeMap = new Map<number, number | null>();
    await Promise.all(
      rows.rows.map(async (r) => {
        const pick = await this.bestSellPool(r.token_id, {
          amountIn: amt,
          minTvlZig: minBestTvl,
          zigUsd,
        });
        if (!pick?.poolId) {
          changeMap.set(r.token_id, null);
          return;
        }
        const pct = await this.changePctForMinutes(pick.poolId, 1440);
        changeMap.set(r.token_id, pct);
      }),
    );

    const data = rows.rows.map((r) => {
      const priceN = r.price_in_zig == null ? null : Number(r.price_in_zig);
      const volN = r.vol_zig == null ? 0 : Number(r.vol_zig);
      const mcapN = r.mcap_zig == null ? null : Number(r.mcap_zig);
      const fdvN = r.fdv_zig == null ? null : Number(r.fdv_zig);
      return {
        tokenId: r.token_id,
        denom: r.denom,
        symbol: r.symbol,
        name: r.name,
        imageUri: r.image_uri,
        createdAt: r.created_at,
        priceNative: priceN,
        priceUsd: priceN != null ? priceN * zigUsd : null,
        mcapNative: mcapN,
        mcapUsd: mcapN != null ? mcapN * zigUsd : null,
        fdvNative: fdvN,
        fdvUsd: fdvN != null ? fdvN * zigUsd : null,
        holders: Number(r.holders || 0),
        volNative: volN,
        volUsd: volN * zigUsd,
        tx: Number(r.tx || 0),
        change24hPct: changeMap.get(r.token_id),
      };
    });

    const filtered = data.filter((x) => x.change24hPct != null);
    const sorted =
      board === 'gainers'
        ? filtered.sort((a, b) => b.change24hPct! - a.change24hPct!)
        : filtered.sort((a, b) => a.change24hPct! - b.change24hPct!);

    const total = sorted.length;
    const pageItems = sorted.slice(offset, offset + limit);

    return {
      success: true,
      data: pageItems,
      meta: { board, bucket, limit, offset, total },
    };
  }

  async swapList(opts: { bucket: string; limit: number; offset: number; includeBest?: boolean; minBestTvl?: number; amt?: number }) {
    const { bucket, limit, offset, includeBest, minBestTvl = 0, amt } = opts;
    const zigUsd = await this.getZigUsd();

    const rows = await this.pg.query<{
      token_id: number;
      symbol: string | null;
      name: string | null;
      denom: string;
      image_uri: string | null;
      exponent: number | null;
      price_in_zig: string | null;
      mcap_zig: string | null;
      fdv_zig: string | null;
      vol_zig: string | null;
      tx: string | null;
      tvl_zig: string | null;
    }>(
      `
      WITH agg AS (
        SELECT p.base_token_id AS token_id,
               SUM(pm.vol_buy_zig + pm.vol_sell_zig) AS vol_zig,
               SUM(pm.tx_buy + pm.tx_sell) AS tx,
               SUM(pm.tvl_zig) AS tvl_zig
        FROM pool_matrix pm
        JOIN pools p ON p.pool_id=pm.pool_id
        WHERE pm.bucket=$1
        GROUP BY p.base_token_id
      )
      SELECT t.token_id, t.symbol, t.name, t.denom, t.image_uri, t.exponent,
             tm.price_in_zig, tm.mcap_zig, tm.fdv_zig,
             a.vol_zig, a.tx, a.tvl_zig
      FROM tokens t
      LEFT JOIN token_matrix tm ON tm.token_id=t.token_id AND tm.bucket=$1
      LEFT JOIN agg a ON a.token_id=t.token_id
      ORDER BY COALESCE(a.vol_zig,0) DESC NULLS LAST
      LIMIT $2 OFFSET $3
    `,
      [bucket, limit, offset],
    );

    const bestMap = new Map<number, any>();
    if (includeBest && rows.rows.length) {
      const picks = await Promise.all(
        rows.rows.map(async (r) => {
          const pick = await this.bestSellPool(r.token_id, {
            amountIn: amt,
            minTvlZig: minBestTvl,
            zigUsd,
          });
          return { id: r.token_id, pick };
        }),
      );
      for (const x of picks) bestMap.set(x.id, x.pick);
    }

    const data = rows.rows.map((r) => {
      const priceN = this.toNum(r.price_in_zig);
      const mcapN = this.toNum(r.mcap_zig);
      const fdvN = this.toNum(r.fdv_zig);
      const volN = this.toNum(r.vol_zig) || 0;
      const tvlN = this.toNum(r.tvl_zig) || 0;

      const base: any = {
        tokenId: r.token_id,
        symbol: r.symbol,
        exponent: r.exponent,
        name: r.name,
        denom: r.denom,
        imageUri: r.image_uri,
        priceNative: priceN,
        priceUsd: priceN != null ? priceN * zigUsd : null,
        mcapNative: mcapN,
        mcapUsd: mcapN != null ? mcapN * zigUsd : null,
        fdvNative: fdvN,
        fdvUsd: fdvN != null ? fdvN * zigUsd : null,
        volNative: volN,
        volUsd: volN * zigUsd,
        tvlNative: tvlN,
        tvlUsd: tvlN * zigUsd,
        tx: this.toNum(r.tx) || 0,
      };

      if (includeBest) {
        const bp = bestMap.get(r.token_id) || null;
        base.bestPool = bp
          ? {
              poolId: String(bp.poolId),
              pairContract: bp.pairContract,
              pairType: bp.pairType,
              fee: bp.fee,
              priceNativeMid: bp.priceInZig,
              tvlNative: bp.tvlZig,
              reserves: { zig: bp.zigReserve, token: bp.tokenReserve },
              sim: bp.sim || null,
              amtUsed: bp.amtUsed,
            }
          : null;
      }
      return base;
    });

    return { success: true, data, meta: { bucket, limit, offset, includeBest: includeBest ? 1 : 0 } };
  }

  /** OPTIMIZED: fully parallelized, single-shot change calc */
  async getOne(
    id: string,
    opts: { priceSource: 'best'; includeBest?: boolean; minBestTvl?: number; amt?: number },
  ) {
    const tok = await this.resolveTokenId(id);
    if (!tok) return { success: false, error: 'token not found' };

    const zigUsd = await this.getZigUsd();
    const includeBest = !!opts.includeBest;
    const minBestTvl = opts.minBestTvl ?? 0;
    const amt = opts.amt;

    const best = await this.bestSellPool(tok.token_id, { amountIn: amt, minTvlZig: minBestTvl, zigUsd });

    // If no pool, return minimal object
    if (!best?.poolId) {
      const srow = await this.pg.query<{
        exponent: number | null;
        image_uri: string | null;
        website: string | null;
        twitter: string | null;
        telegram: string | null;
        description: string | null;
      }>(
        `SELECT exponent, image_uri, website, twitter, telegram, description FROM tokens WHERE token_id=$1`,
        [tok.token_id],
      );
      const s = srow.rows[0] || ({} as any);
      return {
        success: true,
        data: {
          tokenId: String(tok.token_id),
          denom: tok.denom,
          symbol: tok.symbol,
          name: tok.name,
          exponent: s.exponent != null ? Number(s.exponent) : 6,
          imageUri: s.image_uri,
          website: s.website,
          twitter: s.twitter,
          telegram: s.telegram,
          description: s.description,
          price: {
            source: 'best',
            poolId: null,
            native: null,
            usd: null,
            changePct: { '30m': 0, '1h': 0, '4h': 0, '24h': null },
          },
          liquidity: 0,
          liquidityNative: 0,
          ...(includeBest ? { bestPool: null } : {}),
        },
      };
    }

    // === RUN ALL QUERIES IN PARALLEL ===
    const priceQ = this.pg.query<{ price_in_zig: string | null }>(
      `SELECT price_in_zig FROM prices WHERE token_id=$1 AND pool_id=$2 ORDER BY updated_at DESC LIMIT 1`,
      [tok.token_id, best.poolId],
    );
    const statQ = this.pg.query<{
      total_supply_base: string | null;
      max_supply_base: string | null;
      exponent: number | null;
      image_uri: string | null;
      website: string | null;
      twitter: string | null;
      telegram: string | null;
      description: string | null;
    }>(
      `SELECT total_supply_base, max_supply_base, exponent, image_uri, website, twitter, telegram, description
       FROM tokens WHERE token_id=$1`,
      [tok.token_id],
    );
    const tvlQ = this.pg.query<{
      res_base_base: string | null;
      res_quote_base: string | null;
      base_exp: number | null;
      quote_exp: number | null;
      price_in_zig: string | null;
    }>(
      `
      SELECT
        ps.reserve_base_base   AS res_base_base,
        ps.reserve_quote_base  AS res_quote_base,
        tb.exponent            AS base_exp,
        tq.exponent            AS quote_exp,
        (
          SELECT price_in_zig FROM prices pr
           WHERE pr.pool_id = p.pool_id AND pr.token_id = p.base_token_id
           ORDER BY pr.updated_at DESC LIMIT 1
        ) AS price_in_zig
      FROM pools p
      LEFT JOIN pool_state ps   ON ps.pool_id   = p.pool_id
      JOIN tokens tb            ON tb.token_id  = p.base_token_id
      JOIN tokens tq            ON tq.token_id  = p.quote_token_id
      WHERE p.base_token_id = $1 AND p.is_uzig_quote = TRUE
    `,
      [tok.token_id],
    );
    const aggQ = this.pg.query<{
      bucket: string;
      vbuy: string | null;
      vsell: string | null;
      tbuy: string | null;
      tsell: string | null;
      uniq: string | null;
      tvl: string | null;
    }>(
      `
      SELECT pm.bucket,
             COALESCE(SUM(pm.vol_buy_zig),0)    AS vbuy,
             COALESCE(SUM(pm.vol_sell_zig),0)   AS vsell,
             COALESCE(SUM(pm.tx_buy),0)         AS tbuy,
             COALESCE(SUM(pm.tx_sell),0)        AS tsell,
             COALESCE(SUM(pm.unique_traders),0) AS uniq,
             COALESCE(SUM(pm.tvl_zig),0)        AS tvl
        FROM pools p
        JOIN pool_matrix pm ON pm.pool_id=p.pool_id
       WHERE p.base_token_id=$1
         AND pm.bucket = ANY($2)
       GROUP BY pm.bucket
    `,
      [tok.token_id, ['30m', '1h', '4h', '24h']],
    );
    const poolsCountQ = this.pg.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM pools WHERE base_token_id=$1`, [
      tok.token_id,
    ]);
    const holdersQ = this.pg.query<{ holders_count: number }>(
      `SELECT holders_count FROM token_holders_stats WHERE token_id=$1`,
      [tok.token_id],
    );
    const creationQ = this.pg.query<{ first_ts: string | null }>(
      `SELECT MIN(created_at) AS first_ts FROM pools WHERE base_token_id=$1`,
      [tok.token_id],
    );
    const twQ = this.pg.query<{
      handle: string | null;
      user_id: string | null;
      name: string | null;
      is_blue_verified: boolean | null;
      verified_type: string | null;
      profile_picture: string | null;
      cover_picture: string | null;
      followers: string | null;
      following: string | null;
      created_at_twitter: string | null;
      last_refreshed: string | null;
    }>(
      `SELECT handle, user_id, name, is_blue_verified, verified_type, profile_picture, cover_picture,
              followers, following, created_at_twitter, last_refreshed
         FROM token_twitter WHERE token_id=$1`,
      [tok.token_id],
    );
    const changeQ = this.changePctMulti(best.poolId);

    const [pr, srow, live, agg, poolsCountRow, holdersRow, creationRow, tw, chg] = await Promise.all([
      priceQ,
      statQ,
      tvlQ,
      aggQ,
      poolsCountQ,
      holdersQ,
      creationQ,
      twQ,
      changeQ,
    ]);

    const priceNative = pr.rows[0]?.price_in_zig != null ? Number(pr.rows[0].price_in_zig) : null;

    const s = srow.rows[0] || ({} as any);
    const exp = s.exponent != null ? Number(s.exponent) : 6;
    const circ = this.disp(s.total_supply_base, exp);
    const max = this.disp(s.max_supply_base, exp);

    // LIVE TVL sum across UZIG pools
    let tvlZigSum = 0;
    for (const r of live.rows) {
      const Rt = Number(r.res_base_base || 0) / 10 ** Number(r.base_exp ?? 0);
      const Rz = Number(r.res_quote_base || 0) / 10 ** Number(r.quote_exp ?? 0);
      const midZig = Number(r.price_in_zig || 0);
      const tvlZigPool = Rt * midZig + Rz;
      if (Number.isFinite(tvlZigPool)) tvlZigSum += tvlZigPool;
    }
    const liquidityNativeZig = tvlZigSum;
    const liquidityUSD = liquidityNativeZig * zigUsd;

    // rollups
    const buckets = ['30m', '1h', '4h', '24h'] as const;
    const map = new Map(
      agg.rows.map((r) => [
        r.bucket,
        {
          vbuy: Number(r.vbuy || 0),
          vsell: Number(r.vsell || 0),
          tbuy: Number(r.tbuy || 0),
          tsell: Number(r.tsell || 0),
          uniq: Number(r.uniq || 0),
          tvl: Number(r.tvl || 0),
        },
      ]),
    );

    const vol: Record<string, number> = {};
    const volUSD: Record<string, number> = {};
    const txBuckets: Record<string, number> = {};
    for (const b of buckets) {
      const r = map.get(b);
      const v = r ? r.vbuy + r.vsell : 0;
      vol[b] = v;
      volUSD[b] = v * zigUsd;
      txBuckets[b] = r ? r.tbuy + r.tsell : 0;
    }
    const r24 = map.get('24h') || { vbuy: 0, vsell: 0, tbuy: 0, tsell: 0, uniq: 0, tvl: 0 };

    const priceChange = {
      '30m': chg.m30,
      '1h': chg.h1,
      '4h': chg.h4,
      '24h': chg.d1,
    };

    const mcNative = priceNative != null && circ != null ? circ * priceNative : null;
    const fdvNative = priceNative != null && max != null ? max * priceNative : null;

    const poolsCount = Number(poolsCountRow.rows[0]?.c || 0);
    const holders = Number(holdersRow.rows[0]?.holders_count || 0);
    const creation = creationRow.rows[0]?.first_ts || null;

    const bestBlock = includeBest
      ? {
          poolId: String(best.poolId),
          pairContract: best.pairContract,
          pairType: best.pairType,
          fee: best.fee,
          priceNativeMid: best.priceInZig,
          tvlNative: best.tvlZig,
          reserves: { zig: best.zigReserve, token: best.tokenReserve },
          sim: best.sim || null,
          amtUsed: best.amtUsed,
        }
      : undefined;

    return {
      success: true,
      data: {
        tokenId: String(tok.token_id),
        denom: tok.denom,
        symbol: tok.symbol,
        name: tok.name,
        exponent: exp,
        imageUri: s.image_uri,
        website: s.website,
        twitter: s.twitter,
        telegram: s.telegram,
        description: s.description,
        socials: tw.rows[0]
          ? {
              twitter: {
                handle: tw.rows[0].handle,
                userId: tw.rows[0].user_id,
                name: tw.rows[0].name,
                isBlueVerified: !!tw.rows[0].is_blue_verified,
                verifiedType: tw.rows[0].verified_type,
                profilePicture: tw.rows[0].profile_picture,
                coverPicture: tw.rows[0].cover_picture,
                followers: this.toNum(tw.rows[0].followers),
                following: this.toNum(tw.rows[0].following),
                createdAtTwitter: tw.rows[0].created_at_twitter,
                lastRefreshed: tw.rows[0].last_refreshed,
              },
            }
          : {},

        // Price object tied to best pool
        price: {
          source: 'best',
          poolId: String(best.poolId),
          native: priceNative,
          usd: priceNative != null ? priceNative * zigUsd : null,
          changePct: priceChange,
        },

        // New structured caps
        supply: { circulating: circ, max },
        mcap: { native: mcNative, usd: mcNative != null ? mcNative * zigUsd : null },
        fdv: { native: fdvNative, usd: fdvNative != null ? fdvNative * zigUsd : null },

        // Legacy mirrors — renamed to avoid duplicate keys
        priceInNative: priceNative,
        priceInUsd: priceNative != null ? priceNative * zigUsd : null,
        priceSource: 'best',
        poolId: String(best.poolId),
        pools: poolsCount,
        holder: holders,
        creationTime: creation,
        supplyLegacy: max ?? circ,
        circulatingSupply: circ,
        fdvNative,
        fdvLegacy: fdvNative != null ? fdvNative * zigUsd : null,
        mcNative,
        mcLegacy: mcNative != null ? mcNative * zigUsd : null,

        priceChange,
        volume: {
          '30m': vol['30m'],
          '1h': vol['1h'],
          '4h': vol['4h'],
          '24h': vol['24h'],
        },
        volumeUSD: {
          '30m': volUSD['30m'],
          '1h': volUSD['1h'],
          '4h': volUSD['4h'],
          '24h': volUSD['24h'],
        },
        txBuckets,
        uniqueTraders: r24.uniq,
        trade: r24.tbuy + r24.tsell,
        sell: r24.tsell,
        buy: r24.tbuy,
        v: r24.vbuy + r24.vsell,
        vBuy: r24.vbuy,
        vSell: r24.vsell,
        vUSD: (r24.vbuy + r24.vsell) * zigUsd,
        vBuyUSD: r24.vbuy * zigUsd,
        vSellUSD: r24.vsell * zigUsd,

        // Liquidity snapshot
        liquidity: liquidityUSD,
        liquidityNative: liquidityNativeZig,

        ...(includeBest ? { bestPool: bestBlock } : {}),
      },
    };
  }

  async poolsForToken(
    id: string,
    bucket: string,
    limit: number,
    offset: number,
    includeCaps: boolean,
  ) {
    const tok = await this.resolveTokenId(id);
    if (!tok) return { success: false, error: 'token not found' };
    const zigUsd = await this.getZigUsd();

    const header = await this.pg.query<{
      token_id: number;
      symbol: string | null;
      denom: string;
      image_uri: string | null;
      total_supply_base: string | null;
      max_supply_base: string | null;
      exponent: number | null;
    }>(
      `SELECT token_id, symbol, denom, image_uri, total_supply_base, max_supply_base, exponent
       FROM tokens WHERE token_id=$1`,
      [tok.token_id],
    );
    const h = header.rows[0];
    const exp = h?.exponent != null ? Number(h.exponent) : 6;
    const circ = this.disp(h?.total_supply_base, exp);
    const max = this.disp(h?.max_supply_base, exp);

    const rows = await this.pg.query<{
      pair_contract: string;
      base_token_id: number;
      quote_token_id: number;
      is_uzig_quote: boolean;
      created_at: string;
      base_symbol: string | null;
      base_denom: string;
      base_exp: number | null;
      quote_symbol: string | null;
      quote_denom: string;
      quote_exp: number | null;
      tvl_zig: string | null;
      vol_zig: string | null;
      tx: string | null;
      unique_traders: string | null;
      price_in_zig: string | null;
    }>(
      `
      SELECT
        p.pair_contract, p.base_token_id, p.quote_token_id, p.is_uzig_quote, p.created_at,
        b.symbol AS base_symbol, b.denom AS base_denom, b.exponent AS base_exp,
        q.symbol AS quote_symbol, q.denom AS quote_denom, q.exponent AS quote_exp,
        COALESCE(pm.tvl_zig,0) AS tvl_zig,
        COALESCE(pm.vol_buy_zig,0) + COALESCE(pm.vol_sell_zig,0) AS vol_zig,
        COALESCE(pm.tx_buy,0) + COALESCE(pm.tx_sell,0) AS tx,
        COALESCE(pm.unique_traders,0) AS unique_traders,
        pr.price_in_zig
      FROM pools p
      JOIN tokens b ON b.token_id=p.base_token_id
      JOIN tokens q ON q.token_id=p.quote_token_id
      LEFT JOIN pool_matrix pm ON pm.pool_id=p.pool_id AND pm.bucket=$2
      LEFT JOIN LATERAL (
        SELECT price_in_zig
        FROM prices
        WHERE pool_id=p.pool_id AND token_id=p.base_token_id
        ORDER BY updated_at DESC LIMIT 1
      ) pr ON TRUE
      WHERE p.base_token_id=$1
      ORDER BY p.created_at ASC
      LIMIT $3 OFFSET $4
    `,
      [tok.token_id, bucket, limit, offset],
    );

    const data = rows.rows.map((r) => {
      const priceN = r.is_uzig_quote ? this.toNum(r.price_in_zig) : null;
      const tvlN = this.toNum(r.tvl_zig) || 0;
      const volN = this.toNum(r.vol_zig) || 0;
      const mcapN =
        includeCaps && priceN != null && circ != null ? priceN * circ : null;
      const fdvN =
        includeCaps && priceN != null && max != null ? priceN * max : null;

      const item: any = {
        pairContract: r.pair_contract,
        base: {
          tokenId: r.base_token_id,
          symbol: r.base_symbol,
          denom: r.base_denom,
          exponent: this.toNum(r.base_exp),
        },
        quote: {
          tokenId: r.quote_token_id,
          symbol: r.quote_symbol,
          denom: r.quote_denom,
          exponent: this.toNum(r.quote_exp),
        },
        isUzigQuote: r.is_uzig_quote === true,
        createdAt: r.created_at,
        priceNative: priceN,
        priceUsd: priceN != null ? priceN * zigUsd : null,
        tvlNative: tvlN,
        tvlUsd: tvlN * zigUsd,
        volumeNative: volN,
        volumeUsd: volN * zigUsd,
        tx: this.toNum(r.tx) || 0,
        uniqueTraders: this.toNum(r.unique_traders) || 0,
      };

      if (includeCaps) {
        item.mcapNative = mcapN;
        item.mcapUsd = mcapN != null ? mcapN * zigUsd : null;
        item.fdvNative = fdvN;
        item.fdvUsd = fdvN != null ? fdvN * zigUsd : null;
      }
      return item;
    });

    return {
      success: true,
      token: {
        tokenId: h.token_id,
        symbol: h.symbol,
        denom: h.denom,
        imageUri: h.image_uri,
      },
      data,
      meta: { bucket, includeCaps: includeCaps ? 1 : 0 },
    };
  }

  async holders(id: string, limit: number, offset: number) {
    const tok = await this.resolveTokenId(id);
    if (!tok) return { success: false, error: 'token not found' };

    const sup = await this.pg.query<{
      max_supply_base: string | null;
      total_supply_base: string | null;
      exponent: number | null;
    }>(
      `SELECT max_supply_base, total_supply_base, exponent
       FROM tokens WHERE token_id=$1`,
      [tok.token_id],
    );
    const exp = sup.rows[0]?.exponent != null ? Number(sup.rows[0]?.exponent) : 6;
    const maxBase = Number(sup.rows[0]?.max_supply_base || 0);
    const totBase = Number(sup.rows[0]?.total_supply_base || 0);

    const totalRow = await this.pg.query<{ total: string }>(
      `SELECT COUNT(*)::bigint AS total
       FROM holders WHERE token_id=$1 AND balance_base::numeric > 0`,
      [tok.token_id],
    );
    const total = Number(totalRow.rows[0]?.total || 0);

    const { rows } = await this.pg.query<{ address: string; bal: string }>(
      `
      SELECT address, balance_base::numeric AS bal
      FROM holders
      WHERE token_id=$1 AND balance_base::numeric > 0
      ORDER BY bal DESC
      LIMIT $2 OFFSET $3
    `,
      [tok.token_id, limit, offset],
    );

    const top10 = rows.slice(0, 10).reduce((a, r) => a + Number(r.bal), 0);
    const pctTop10Max = maxBase > 0 ? (top10 / maxBase) * 100 : null;

    const holders = rows.map((r) => {
      const balDisp = Number(r.bal) / 10 ** exp;
      const pctMax = maxBase > 0 ? (Number(r.bal) / maxBase) * 100 : null;
      const pctTot = totBase > 0 ? (Number(r.bal) / totBase) * 100 : null;
      return {
        address: r.address,
        balance: balDisp,
        pctOfMax: pctMax,
        pctOfTotal: pctTot,
      };
    });

    return {
      success: true,
      data: holders,
      meta: {
        limit,
        offset,
        totalHolders: total,
        top10PctOfMax: pctTop10Max,
      },
    };
  }

  async security(id: string) {
    const tok = await this.resolveTokenId(id);
    if (!tok) return { success: false, error: 'token not found' };

    const sq = await this.pg.query<{
      token_id: number;
      denom: string;
      is_mintable: boolean | null;
      can_change_minting_cap: boolean | null;
      max_supply_base: string | null;
      total_supply_base: string | null;
      creator_address: string | null;
      creator_balance_base: string | null;
      creator_pct_of_max: number | null;
      top10_pct_of_max: number | null;
      holders_count: number | null;
      first_seen_at: string | null;
      checked_at: string | null;
    }>(
      `
      SELECT
        token_id,
        denom,
        is_mintable,
        can_change_minting_cap,
        max_supply_base,
        total_supply_base,
        creator_address,
        creator_balance_base,
        creator_pct_of_max,
        top10_pct_of_max,
        holders_count,
        first_seen_at,
        checked_at
      FROM public.token_security
      WHERE token_id=$1
      LIMIT 1
    `,
      [tok.token_id],
    );

    const s = sq.rows[0] || null;

    const tq = await this.pg.query<{ exponent: number | null; created_at: string }>(
      `SELECT exponent, created_at FROM public.tokens WHERE token_id=$1`,
      [tok.token_id],
    );
    const exp = tq.rows[0]?.exponent != null ? Number(tq.rows[0]?.exponent) : 6;

    const toDisp = (v: any) => (v == null ? null : Number(v) / 10 ** exp);
    const num = (v: any, d = 0) => (v == null ? d : Number(v));

    const maxSupplyDisp = toDisp(s?.max_supply_base);
    const totalSupplyDisp = toDisp(s?.total_supply_base);
    const creatorBalDisp = toDisp(s?.creator_balance_base);

    const creatorPctOfMax = num(s?.creator_pct_of_max, 0);
    const top10PctOfMax = num(s?.top10_pct_of_max, 0);
    const holdersCount = num(s?.holders_count, 0);

    const penalties: Array<{ k: string; pts: number }> = [];
    const bonuses: Array<{ k: string; pts: number }> = [];

    if (s?.is_mintable === true) penalties.push({ k: 'is_mintable', pts: 12 });
    else bonuses.push({ k: 'not_mintable', pts: 4 });

    if (s?.can_change_minting_cap === true) penalties.push({ k: 'can_change_minting_cap', pts: 8 });

    if (top10PctOfMax >= 75) penalties.push({ k: 'top10>=75%', pts: 20 });
    else if (top10PctOfMax >= 50) penalties.push({ k: 'top10>=50%', pts: 12 });
    else if (top10PctOfMax >= 30) penalties.push({ k: 'top10>=30%', pts: 6 });
    else bonuses.push({ k: 'top10<30%', pts: 4 });

    if (creatorPctOfMax >= 25) penalties.push({ k: 'creator>=25%', pts: 18 });
    else if (creatorPctOfMax >= 10) penalties.push({ k: 'creator>=10%', pts: 10 });
    else if (creatorPctOfMax > 0) bonuses.push({ k: 'creator<10%', pts: 3 });

    if (holdersCount < 100) penalties.push({ k: 'holders<100', pts: 8 });
    else if (holdersCount < 1000) penalties.push({ k: 'holders<1k', pts: 4 });
    else if (holdersCount >= 10000) bonuses.push({ k: 'holders>=10k', pts: 5 });
    else if (holdersCount >= 50000) bonuses.push({ k: 'holders>=50k', pts: 10 });

    if (s?.is_mintable === false && s?.max_supply_base != null && s?.total_supply_base != null) {
      if (String(s.max_supply_base) === String(s.total_supply_base)) {
        bonuses.push({ k: 'fully_minted_equals_max', pts: 4 });
      }
    }

    const firstSeen = s?.first_seen_at ? new Date(s.first_seen_at) : null;
    if (firstSeen) {
      const daysAlive = (Date.now() - firstSeen.getTime()) / (1000 * 60 * 60 * 24);
      if (daysAlive >= 180) bonuses.push({ k: 'age>=180d', pts: 6 });
      else if (daysAlive >= 90) bonuses.push({ k: 'age>=90d', pts: 4 });
      else if (daysAlive >= 30) bonuses.push({ k: 'age>=30d', pts: 2 });
    }

    let score = 100;
    for (const p of penalties) score -= p.pts;
    for (const b of bonuses) score += b.pts;
    score = Math.max(1, Math.min(99, Math.round(score)));

    const checks = {
      isMintable: !!s?.is_mintable,
      canChangeMintingCap: !!s?.can_change_minting_cap,
      maxSupply: maxSupplyDisp,
      totalSupply: totalSupplyDisp,
      top10PctOfMax: Number(top10PctOfMax.toFixed(4)),
      creatorPctOfMax: Number(creatorPctOfMax.toFixed(4)),
      holdersCount: holdersCount,
    };

    const dev = {
      tokenTotalSupply: totalSupplyDisp,
      creatorAddress: s?.creator_address || null,
      creatorBalance: creatorBalDisp,
      creatorPctOfMax: Number(creatorPctOfMax.toFixed(4)),
      topHoldersPctOfMax: Number(top10PctOfMax.toFixed(4)),
      holdersCount: holdersCount,
      firstSeenAt: s?.first_seen_at || null,
    };

    const categories = {
      supply: {
        isMintable: !!s?.is_mintable,
        canChangeMintingCap: !!s?.is_mintable && !!s?.can_change_minting_cap,
        maxSupply: maxSupplyDisp,
        totalSupply: totalSupplyDisp,
      },
      distribution: {
        top10PctOfMax: Number(top10PctOfMax.toFixed(4)),
        creatorPctOfMax: Number(creatorPctOfMax.toFixed(4)),
      },
      adoption: {
        holdersCount: holdersCount,
        firstSeenAt: s?.first_seen_at || null,
      },
    };

    return {
      success: true,
      data: {
        score,
        penalties,
        bonuses,
        categories,
        checks,
        dev,
        lastUpdated: s?.checked_at || null,
        source: 'token_security',
      },
    };
  }

  /* ------------ OHLCV (advanced) ------------ */

  private tfToSec(tf?: string) {
    const map: Record<string, number> = {
      '1m': 60,
      '5m': 300,
      '15m': 900,
      '30m': 1800,
      '1h': 3600,
      '2h': 7200,
      '4h': 14400,
      '8h': 28800,
      '12h': 43200,
      '1d': 86400,
      '3d': 259200,
      '5d': 432000,
      '1w': 604800,
      '1M': 2592000,
      '3M': 7776000,
    };
    if (map[tf || '']) return map[tf || '']!;
    const g = /^(\d+)([mhdwM])$/.exec(tf || '');
    if (!g) return 60;
    const mult: Record<string, number> = {
      m: 60,
      h: 3600,
      d: 86400,
      w: 604800,
      M: 2592000,
    };
    return Number(g[1]) * (mult[g[2]] || 60);
  }

  async ohlcvAdvanced(
    id: string,
    q: {
      tf?: string;
      mode?: 'price' | 'mcap';
      unit?: 'native' | 'usd';
      priceSource?: 'best' | 'all' | 'pool';
      poolId?: string;
      pair?: string;
      fill?: 'prev' | 'zero' | 'none';
      minBestTvl?: string | number;
      amt?: string | number;
      to?: string;
      from?: string;
      span?: string;
      window?: string | number;
    },
  ) {
    const tok = await this.resolveTokenId(id);
    if (!tok) return { success: false, error: 'token not found' };

    const tf = q.tf || '1m';
    const stepSec = this.tfToSec(tf);
    const mode = (q.mode || 'price').toLowerCase() as 'price' | 'mcap';
    const unit = (q.unit || 'native').toLowerCase() as 'native' | 'usd';
    const priceSource = (q.priceSource || 'best').toLowerCase() as 'best' | 'all' | 'pool';
    const poolIdParam = q.poolId;
    const pairParam = q.pair;
    const fill = (q.fill || 'none').toLowerCase() as 'prev' | 'zero' | 'none';
    const minBestTvl = Number(q.minBestTvl ?? 0);
    const amt = q.amt != null ? Number(q.amt) : undefined;

    const now = new Date();
    let toIso = q.to || now.toISOString();
    let fromIso = q.from || null;

    if (!fromIso) {
      if (q.span) {
        const spanSec = this.tfToSec(q.span);
        const to = new Date(toIso);
        fromIso = new Date(to.getTime() - spanSec * 1000).toISOString();
      } else if (q.window) {
        const bars = Math.max(
          1,
          Math.min(parseInt(String(q.window), 10) || 300, 5000),
        );
        const to = new Date(toIso);
        fromIso = new Date(to.getTime() - bars * stepSec * 1000).toISOString();
      } else {
        const bars = tf === '1m' ? 1440 : 300;
        fromIso = new Date(
          new Date(toIso).getTime() - bars * stepSec * 1000,
        ).toISOString();
      }
    }

    const zigUsd = await this.getZigUsd();

    // supply for mcap
    const ss = await this.pg.query<{
      total_supply_base: string | null;
      exponent: number | null;
    }>(
      `SELECT total_supply_base, exponent FROM tokens WHERE token_id=$1`,
      [tok.token_id],
    );
    const exp = ss.rows[0]?.exponent != null ? Number(ss.rows[0]?.exponent) : 6;
    const circ =
      ss.rows[0]?.total_supply_base != null
        ? Number(ss.rows[0].total_supply_base) / 10 ** exp
        : null;

    // Determine pool set + seed
    let headerSQL = ``;
    let params: any[] = [];
    let seedPrevClose: number | null = null;

    if (priceSource === 'all') {
      params = [tok.token_id, fromIso, toIso, stepSec];
      headerSQL = `
        WITH src AS (
          SELECT o.pool_id, o.bucket_start, o.open, o.high, o.low, o.close, o.volume_zig, o.trade_count
          FROM ohlcv_1m o
          JOIN pools p ON p.pool_id=o.pool_id
          WHERE p.base_token_id=$1 AND p.is_uzig_quote=TRUE
            AND o.bucket_start >= $2::timestamptz AND o.bucket_start < $3::timestamptz
        ),`;
      const qx = await this.pg.query<{ close: number | null }>(
        `
        SELECT o.close FROM ohlcv_1m o
        JOIN pools p ON p.pool_id=o.pool_id
        WHERE p.base_token_id=$1 AND p.is_uzig_quote=TRUE
          AND o.bucket_start < $2::timestamptz
        ORDER BY o.bucket_start DESC LIMIT 1
      `,
        [tok.token_id, fromIso],
      );
      seedPrevClose =
        qx.rows[0]?.close != null ? Number(qx.rows[0].close) : null;
    } else if (priceSource === 'pool') {
      let poolRow: { pool_id: number } | null = null;
      if (poolIdParam || pairParam) {
        const qr = await this.pg.query<{ pool_id: number }>(
          `SELECT pool_id FROM pools
           WHERE (pool_id::text=$1 OR pair_contract=$1) AND base_token_id=$2
           LIMIT 1`,
          [poolIdParam || pairParam, tok.token_id],
        );
        poolRow = qr.rows[0] || null;
      }
      if (!poolRow?.pool_id) {
        return {
          success: true,
          data: [],
          meta: { tf, mode, unit, fill, priceSource: 'pool', poolId: null },
        };
      }
      params = [poolRow.pool_id, fromIso, toIso, stepSec];
      headerSQL = `
        WITH src AS (
          SELECT o.pool_id, o.bucket_start, o.open, o.high, o.low, o.close, o.volume_zig, o.trade_count
          FROM ohlcv_1m o
          WHERE o.pool_id=$1
            AND o.bucket_start >= $2::timestamptz AND o.bucket_start < $3::timestamptz
        ),`;
      const qx = await this.pg.query<{ close: number | null }>(
        `
        SELECT close FROM ohlcv_1m
         WHERE pool_id=$1 AND bucket_start < $2::timestamptz
         ORDER BY bucket_start DESC LIMIT 1
      `,
        [poolRow.pool_id, fromIso],
      );
      seedPrevClose =
        qx.rows[0]?.close != null ? Number(qx.rows[0].close) : null;
    } else {
      // best (default)
      const best = await this.bestSellPool(tok.token_id, {
        amountIn: amt,
        minTvlZig: minBestTvl,
        zigUsd,
      });
      if (!best?.poolId) {
        return {
          success: true,
          data: [],
          meta: { tf, mode, unit, fill, priceSource: 'best', poolId: null },
        };
      }
      params = [best.poolId, fromIso, toIso, stepSec];
      headerSQL = `
        WITH src AS (
          SELECT o.pool_id, o.bucket_start, o.open, o.high, o.low, o.close, o.volume_zig, o.trade_count
          FROM ohlcv_1m o
          WHERE o.pool_id=$1
            AND o.bucket_start >= $2::timestamptz AND o.bucket_start < $3::timestamptz
        ),`;
      const qx = await this.pg.query<{ close: number | null }>(
        `
        SELECT close FROM ohlcv_1m
         WHERE pool_id=$1 AND bucket_start < $2::timestamptz
         ORDER BY bucket_start DESC LIMIT 1
      `,
        [best.poolId, fromIso],
      );
      seedPrevClose =
        qx.rows[0]?.close != null ? Number(qx.rows[0].close) : null;
    }

    const rs = await this.pg.query<{
      ts_sec: string;
      open: string | null;
      high: string | null;
      low: string | null;
      close: string | null;
      volume_native: string | null;
      trades: string | null;
    }>(
      `
      ${headerSQL}
      tagged AS (
        SELECT
          bucket_start,
          open,
          high,
          low,
          close,
          volume_zig,
          trade_count,
          to_timestamp(floor(extract(epoch from bucket_start)/$4)*$4) AT TIME ZONE 'UTC' AS bucket_ts
        FROM src
      ),
      sums AS (
        SELECT
          bucket_ts,
          MIN(low)  AS low,
          MAX(high) AS high,
          SUM(volume_zig)  AS volume_native,
          SUM(trade_count) AS trades
        FROM tagged
        GROUP BY bucket_ts
      ),
      firsts AS (
        SELECT DISTINCT ON (bucket_ts) bucket_ts, open
        FROM tagged
        ORDER BY bucket_ts, bucket_start ASC
      ),
      lasts AS (
        SELECT DISTINCT ON (bucket_ts) bucket_ts, close
        FROM tagged
        ORDER BY bucket_ts, bucket_start DESC
      )
      SELECT
        EXTRACT(EPOCH FROM s.bucket_ts)::bigint AS ts_sec,
        f.open,
        s.high,
        s.low,
        l.close,
        s.volume_native,
        s.trades
      FROM sums s
      LEFT JOIN firsts f USING (bucket_ts)
      LEFT JOIN lasts  l USING (bucket_ts)
      ORDER BY ts_sec ASC
    `,
      params,
    );

    // JS gap fill
    const start =
      Math.floor(new Date(fromIso!).getTime() / 1000 / stepSec) * stepSec;
    const end =
      Math.floor(new Date(toIso!).getTime() / 1000 / stepSec) * stepSec;

    const bySec = new Map<number, any>(
      rs.rows.map((r) => [
        Number(r.ts_sec),
        {
          sec: Number(r.ts_sec),
          open: Number(r.open),
          high: Number(r.high),
          low: Number(r.low),
          close: Number(r.close),
          volume: Number(r.volume_native),
          trades: Number(r.trades),
        },
      ]),
    );

    let prevClose =
      fill === 'prev' && Number.isFinite(Number(seedPrevClose))
        ? Number(seedPrevClose)
        : null;
    const out: Array<{
      ts_sec: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      trades: number;
    }> = [];

    for (let ts = start; ts <= end; ts += stepSec) {
      const r = bySec.get(ts);
      if (r) {
        const openAdj = prevClose != null ? prevClose : r.open;
        const highAdj = Math.max(r.high, openAdj);
        const lowAdj = Math.min(r.low, openAdj);
        const base = {
          ts_sec: ts,
          open: openAdj,
          high: highAdj,
          low: lowAdj,
          close: r.close,
          volume: r.volume,
          trades: r.trades,
        };
        out.push(base);
        prevClose = base.close;
      } else if (fill !== 'none') {
        if (fill === 'prev' && prevClose != null) {
          out.push({
            ts_sec: ts,
            open: prevClose,
            high: prevClose,
            low: prevClose,
            close: prevClose,
            volume: 0,
            trades: 0,
          });
        } else if (fill === 'zero') {
          out.push({
            ts_sec: ts,
            open: 0,
            high: 0,
            low: 0,
            close: 0,
            volume: 0,
            trades: 0,
          });
          prevClose = 0;
        }
      }
    }

    const conv = out.map((b) => {
      const o: any = { ...b };
      if (mode === 'mcap' && circ != null) {
        o.open *= circ;
        o.high *= circ;
        o.low *= circ;
        o.close *= circ;
      }
      if (unit === 'usd') {
        o.open *= zigUsd;
        o.high *= zigUsd;
        o.low *= zigUsd;
        o.close *= zigUsd;
        o.volume *= zigUsd;
      }
      return o;
    });

    return {
      success: true,
      data: conv,
      meta: {
        tf,
        mode,
        unit,
        fill,
        priceSource,
        stepSec,
        alignedFromSec: start,
        alignedToSecExclusive: end + stepSec,
        prevCloseSeed: Number.isFinite(Number(seedPrevClose))
          ? seedPrevClose
          : null,
      },
    };
  }

  async bestPool(id: string, opts: { minBestTvl?: number; amt?: number }) {
    const tok = await this.resolveTokenId(id);
    if (!tok) return { success: false, error: 'token not found' };
    const zigUsd = await this.getZigUsd();

    const best = await this.bestSellPool(tok.token_id, {
      amountIn: opts.amt,
      minTvlZig: opts.minBestTvl ?? 0,
      zigUsd,
    });
    if (!best) return { success: true, data: null };

    return {
      success: true,
      data: {
        poolId: best.poolId,
        pairContract: best.pairContract,
        pairType: best.pairType,
        fee: best.fee,
        priceNativeMid: best.priceInZig,
        tvlNative: best.tvlZig,
        reserves: { zig: best.zigReserve, token: best.tokenReserve },
        sim: best.sim || null,
        amtUsed: best.amtUsed,
      },
    };
  }
}
