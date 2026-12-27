import { Router, type Request, type Response } from 'express';
import { db } from '../db/client';
import { products, priceHistory, alerts, userProducts, categories, users } from '../db/schema';
import { eq, desc, sql, and, asc, inArray } from 'drizzle-orm';
import { affiliateUrl } from '../scraper/amazon';
import { cleanVariantLabel } from '../lib/variants';
import { collectState, pollAction, unavailableText } from '../lib/collecting';
import { buildSelector, ownLabel, collapseByGroup, dimTitle, type RawVariant, type CatalogInfo } from '../lib/groups';
import { requireAuth } from '../middleware/auth';
import { isAdmin } from '../middleware/admin';
import { onScrapeUpdate } from '../lib/product-events';
import { getAliExpressClient, discoverAndPersistEquivalent, extractBrandModel } from '../marketplaces/aliexpress';
import { upsertAEProductSql } from '../marketplaces/aliexpress/persist';

// Date the all-time minimum was first seen (history is newest-first), used for
// "desde …" in the price card. It used to show the product's creation date.
function minPriceSince(history: Array<{ price: unknown; scrapedAt: Date }>, minPrice: number | null): Date | null {
  if (minPrice === null) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    if (parseFloat(String(history[i].price)) === minPrice) return history[i].scrapedAt;
  }
  return null;
}

const router = Router();

// ── GET /privacidad — Privacy & cookies policy ───────────────────────────────
// Optional PRIVACY_CONTACT_EMAIL and LEGAL_NAME env vars fill in who to contact / who is responsible.
router.get('/privacidad', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.render('privacy', {
    legalName: (process.env.LEGAL_NAME ?? '').trim(),
    contactEmail: (process.env.PRIVACY_CONTACT_EMAIL ?? '').trim(),
  });
});

// ── GET /robots.txt — Crawler directives ─────────────────────────────────────
// Allow public pages; block admin + auth + bare /search (the URL is
// query-driven and would produce empty results in the index). Points
// crawlers to the sitemap so Google discovers every /p/:asin without
// having to follow links from /ofertas.
router.get('/robots.txt', (_req: Request, res: Response) => {
  const siteUrl = (process.env.SITE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send([
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin/',
    'Disallow: /auth/',
    'Disallow: /search',
    'Disallow: /account',
    '',
    // Baidu brings no visitors and its renderer keeps opening the live-update
    // streams of the product pages. A crawler with its own group ignores `*`.
    'User-agent: Baiduspider',
    'Disallow: /',
    '',
    `Sitemap: ${siteUrl}/sitemap.xml`,
    '',
  ].join('\n'));
});

// ── GET /sitemap.xml — Discovery feed for search engines ─────────────────────
// Emits one <url> per active+available product plus the static landing
// pages. lastmod tracks last_metadata_at so Google re-crawls products
// after a fresh scrape. Cached 1h at the HTTP layer — sitemap content
// only changes when products are added/removed/renamed; hourly is fine.
router.get('/sitemap.xml', async (_req: Request, res: Response) => {
  const siteUrl = (process.env.SITE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  const rows = await db.execute(sql`
    SELECT asin,
           COALESCE(last_metadata_at, created_at) AS lastmod
    FROM products
    WHERE is_active = TRUE AND is_available = TRUE
    ORDER BY asin
  `);
  // XML-escape the runtime URL host (defensive; siteUrl is config but no harm).
  const xmlEscape = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const u = xmlEscape(siteUrl);
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    `  <url><loc>${u}/ofertas</loc><changefreq>hourly</changefreq><priority>1.0</priority></url>`,
    `  <url><loc>${u}/ofertas/aliexpress</loc><changefreq>hourly</changefreq><priority>0.8</priority></url>`,
  ];
  for (const r of rows.rows as Array<{ asin: string; lastmod: Date | string | null }>) {
    const lastmodIso = r.lastmod
      ? new Date(r.lastmod).toISOString().slice(0, 10)
      : null;
    parts.push(
      `  <url><loc>${u}/p/${r.asin}</loc>${lastmodIso ? `<lastmod>${lastmodIso}</lastmod>` : ''}<changefreq>daily</changefreq><priority>0.7</priority></url>`,
    );
  }
  parts.push('</urlset>', '');
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(parts.join('\n'));
});

// ── GET /search — Cross-marketplace public search ───────────────────────────
// ILIKE over Amazon products + AliExpress catalog, mixed and sorted by
// discount % so the most compelling deals float up regardless of source.
// Anonymous-friendly (no login required) — built for SEO and viral
// discovery. Empty query renders the input but no results.
router.get('/search', async (req: Request, res: Response) => {
  const q       = String(req.query.q ?? '').trim();
  const mp      = String(req.query.marketplace ?? '').toLowerCase();
  const marketplace: 'amazon' | 'aliexpress' | 'all' =
    mp === 'amazon' || mp === 'aliexpress' ? mp : 'all';
  const page    = Math.max(1, parseInt(String(req.query.page ?? '1'), 10));
  const perPage = 24;
  const offset  = (page - 1) * perPage;

  let amazonRows: any[] = [];
  let aeRows: any[]     = [];

  if (q.length >= 2) {
    const pattern = '%' + q.replace(/[%_]/g, m => '\\' + m) + '%';
    // Amazon side: only public-eligible products (is_active + is_available)
    // so we never surface stale / blacklisted catalog entries to anons.
    const az = marketplace === 'aliexpress' ? { rows: [] } : await db.execute(sql`
      SELECT
        'amazon'              AS marketplace,
        p.id::text            AS "id",
        p.asin                AS "ref",
        p.name                AS "title",
        p.image_url           AS "imageUrl",
        (SELECT ph.price::float FROM price_history ph
          WHERE ph.product_id = p.id ORDER BY ph.scraped_at DESC LIMIT 1) AS "currentPrice",
        p.deal_score::float   AS "dealScore",
        p.is_on_sale          AS "isOnSale",
        p.sale_tier           AS "saleTier",
        p.group_id            AS "groupId",
        '/p/' || p.asin       AS "href"
      FROM products p
      WHERE p.is_active = TRUE AND p.is_available = TRUE
        AND p.name ILIKE ${pattern} ESCAPE '\\'
    `);
    amazonRows = collapseByGroup(az.rows as any[]);   // one result per article, not per size/colour

    const aeRowsSql = sql`
      SELECT
        'aliexpress'          AS marketplace,
        p.product_id          AS "id",
        p.product_id          AS "ref",
        p.title               AS "title",
        p.image_url           AS "imageUrl",
        p.sale_price::float   AS "currentPrice",
        p.discount_pct::float AS "dealScore",
        (p.discount_pct IS NOT NULL AND p.discount_pct > 0) AS "isOnSale",
        p.sale_tier           AS "saleTier",
        '/ae/' || p.product_id AS "href"
      FROM aliexpress_products p
      WHERE p.is_available = TRUE
        AND p.title ILIKE ${pattern} ESCAPE '\\'
    `;
    const ae = marketplace === 'amazon' ? { rows: [] } : await db.execute(aeRowsSql);
    aeRows = ae.rows as any[];

    // Live AE fallback. Our local catalog only contains AE products that
    // someone has tracked or that surfaced as a similar — for fresh
    // queries (most of them) the local result will be empty. Fire the
    // affiliate API, upsert results into our catalog, then re-query
    // local so the rendered shape stays identical. Only on page 1
    // (paginating mixed live+local is overkill for v1) and only when
    // we have a meaningful keyword and few local hits.
    const aeClient = getAliExpressClient();
    const LOCAL_RESULTS_FALLBACK_THRESHOLD = 8;
    if (
      marketplace !== 'amazon'
      && aeClient
      && page === 1
      && aeRows.length < LOCAL_RESULTS_FALLBACK_THRESHOLD
    ) {
      try {
        const live = await Promise.race([
          aeClient.productQuery({ keywords: q, pageSize: 20 }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('ae-live-search-timeout')), 5000),
          ),
        ]);
        if (live?.products?.length) {
          // Upsert all in parallel. Idempotent — the existing rows from
          // the ILIKE pass above just get refreshed.
          await Promise.all(live.products.map(p => db.execute(upsertAEProductSql(p))));
          aeRows = (await db.execute(aeRowsSql)).rows as any[];
        }
      } catch (err) {
        // Falling back to whatever the local ILIKE returned is fine —
        // no need to surface the error to anonymous users.
        console.warn(`[search] AE live productQuery for "${q}" failed: ${(err as Error).message}`);
      }
    }
  }

  // Merge + sort: deal_score / discount_pct desc, NULL last, then alpha.
  const merged = [...amazonRows, ...aeRows].sort((a, b) => {
    const da = a.dealScore ?? -1;
    const db_ = b.dealScore ?? -1;
    if (db_ !== da) return db_ - da;
    return String(a.title).localeCompare(String(b.title));
  });

  const paged      = merged.slice(offset, offset + perPage);
  const totalPages = Math.max(1, Math.ceil(merged.length / perPage));

  res.render('search', {
    user:       req.session.userId ? { email: req.session.userEmail } : null,
    isAdmin:    isAdmin(req),
    q,
    marketplace,
    results:    paged,
    page,
    totalPages,
    totalCount: merged.length,
  });
});

// ── GET /m — PWA app home ────────────────────────────────────────────────────
// `start_url` of the installed PWA. Built to be glanceable: a single hero
// deal as the dominant visual, a 2×2 grid of runners-up, an optional
// "your activity" card for logged-in users. Anonymous users see the same
// shell with login/register CTAs instead. /ofertas remains the public
// landing for browser visitors; /m is the in-app destination.
router.get('/m', async (req: Request, res: Response) => {
  const rows = await db.execute(sql`
    SELECT
      p.id, p.asin, p.name, p.image_url AS "imageUrl",
      p.deal_score::float AS "dealScore",
      p.sale_tier         AS "saleTier",
      p.group_id          AS "groupId",
      p.url,
      (SELECT ph.price::float FROM price_history ph WHERE ph.product_id = p.id ORDER BY ph.scraped_at DESC LIMIT 1) AS "currentPrice",
      (SELECT MAX(ph2.price)::float FROM price_history ph2 WHERE ph2.product_id = p.id) AS "maxPrice"
    FROM products p
    WHERE p.is_active    = TRUE
      AND p.is_available = TRUE
      AND p.is_on_sale   = TRUE
      AND p.deal_score IS NOT NULL
    ORDER BY p.deal_score DESC NULLS LAST
    LIMIT 40
  `);

  const deals = collapseByGroup(rows.rows as any[]).slice(0, 5).map(p => ({
    ...p,
    amazonUrl: affiliateUrl(p.url),
    savedPct: (p.maxPrice && p.currentPrice && p.maxPrice > 0)
      ? Math.round((1 - p.currentPrice / p.maxPrice) * 100)
      : null,
  }));

  // Activity card: logged-in users see follow + alert counts at a glance.
  // Skipped entirely (rendered as a login CTA in the view) for anons.
  let activity: { followCount: number; alertCount: number } | null = null;
  if (req.session.userId) {
    const aRow = await db.execute(sql`
      SELECT
        (SELECT COUNT(*) FROM user_products WHERE user_id = ${req.session.userId})                                AS follows,
        (SELECT COUNT(*) FROM alerts WHERE user_id = ${req.session.userId} AND is_active = TRUE)                  AS armed
    `);
    const r = aRow.rows[0] as { follows: string | number; armed: string | number } | undefined;
    activity = {
      followCount: Number(r?.follows ?? 0),
      alertCount:  Number(r?.armed   ?? 0),
    };
  }

  res.render('app-home', {
    hero:      deals[0] ?? null,
    runners:   deals.slice(1, 5),
    activity,
    user:      req.session.userId ? { email: req.session.userEmail } : null,
    isAdmin:   isAdmin(req),
  });
});


// ── "Choose your option and price" panel ─────────────────────────────────────────────────────
export interface OptionRow {
  asin: string; label: string; selectable: boolean;
  productId: number | null; price: number | null; available: boolean | null;
  followed: boolean; threshold: number | null;
  /** In the catalog, never read yet and recent: its price is about to appear. */
  reading: boolean;
  /** Selector row it belongs to ("Talla", "Color"…), when known. */
  dimTitle: string | null;
}
export interface OptionsView {
  asin: string;
  current: OptionRow;
  /** Options of this page's selector that can still be followed (Amazon offers them, not followed yet). */
  others: OptionRow[];
  /** Options Amazon marks as unavailable (shown struck through in the selector, cannot be followed). */
  unavailableCount: number;
  /** Other options of the same article that this user already follows (any page of the group), with their alert. */
  alsoFollowed: Array<{ asin: string; label: string; price: number | null; threshold: number | null; productId: number }>;
  /** The scrape that reads the options is still running (shown right after adding a product). */
  pending: boolean;
  /** Open the panel automatically (coming from "add product"). */
  open: boolean;
  /** Keep the "Seguir otra opción" list expanded (it was open when the panel refreshed). */
  detailsOpen: boolean;
  /** Changes whenever something the panel shows changes; the poll sends it back to skip useless swaps. */
  sig: string;
}

/** One row per option of a product (the product itself + its variants) for a logged-in user. */
async function buildOptionsView(product: { id: number; asin: string; variants_json?: string | null; created_at?: Date | string | null; group_id?: number | null; variant_label?: string | null }, userId: number, opts: { open: boolean; detailsOpen?: boolean }): Promise<OptionsView> {
  let variants: Array<{ asin: string; label: string; selectable: boolean; dim?: string }> = [];
  try { variants = product.variants_json ? JSON.parse(String(product.variants_json)) : []; } catch { /* malformed */ }
  variants = variants.filter(v => v && /^[A-Z0-9]{10}$/.test(v.asin) && v.asin !== product.asin && !(v as any).self);
  variants = [...new Map(variants.map(v => [v.asin, v] as const)).values()];   // one row per ASIN

  const asins = [product.asin, ...variants.map(v => v.asin)];
  const rows = await db.execute(sql`
    SELECT p.id, p.asin, p.is_available AS "available",
      (p.last_checked_at IS NULL AND p.created_at > NOW() - INTERVAL '20 minutes') AS "reading",
      (SELECT price::float FROM price_history WHERE product_id = p.id ORDER BY scraped_at DESC LIMIT 1) AS price,
      EXISTS (SELECT 1 FROM user_products up WHERE up.product_id = p.id AND up.user_id = ${userId}) AS followed,
      (SELECT threshold_price::float FROM alerts a WHERE a.product_id = p.id AND a.user_id = ${userId}
         AND a.alert_type = 'price' AND a.is_active ORDER BY a.id DESC LIMIT 1) AS threshold
    FROM products p
    WHERE p.is_active = TRUE AND p.asin IN (${sql.join(asins.map(a => sql`${a}`), sql`, `)})
    ORDER BY (SELECT COUNT(*) FROM price_history ph WHERE ph.product_id = p.id) DESC
  `);
  const byAsin = new Map<string, any>();
  for (const r of rows.rows as any[]) if (!byAsin.has(r.asin)) byAsin.set(r.asin, r);   // most-history row wins

  const mk = (asin: string, label: string, selectable: boolean, dim: string | null = null): OptionRow => {
    const r = byAsin.get(asin);
    return { asin, label, selectable, productId: r?.id ?? null, price: r?.price ?? null, available: r ? !!r.available : null, followed: !!r?.followed, threshold: r?.threshold ?? null, reading: !!r && r.price == null && !!r.reading, dimTitle: dim ? dimTitle(dim) : null };
  };
  const ageMs = product.created_at ? Date.now() - new Date(product.created_at).getTime() : Infinity;
  const current = mk(product.asin, product.variant_label || 'Esta opción', true);
  const all = variants.map(v => mk(v.asin, cleanVariantLabel(v.label), v.selectable !== false, v.dim ?? null));

  // Other options of this article the user already follows (they may live on any page of the group).
  const alsoFollowed: OptionsView['alsoFollowed'] = [];
  if (product.group_id) {
    const g = await db.execute(sql`
      SELECT p.id, p.asin, p.variant_label AS label,
        (SELECT price::float FROM price_history WHERE product_id = p.id ORDER BY scraped_at DESC LIMIT 1) AS price,
        (SELECT threshold_price::float FROM alerts a WHERE a.product_id = p.id AND a.user_id = ${userId}
           AND a.alert_type = 'price' AND a.is_active ORDER BY a.id DESC LIMIT 1) AS threshold
      FROM products p JOIN user_products up ON up.product_id = p.id AND up.user_id = ${userId}
      WHERE p.group_id = ${product.group_id} AND p.id <> ${product.id} AND p.is_active = TRUE
      ORDER BY p.variant_label NULLS LAST, p.asin`);
    for (const r of g.rows as any[]) alsoFollowed.push({ asin: r.asin, label: r.label || r.asin, price: r.price, threshold: r.threshold, productId: r.id });
  }
  const followedAsins = new Set(alsoFollowed.map(f => f.asin));
  // Followable = Amazon offers it (selector row not struck through) and it is not already listed above.
  const others = all.filter(o => o.selectable && o.available !== false && !followedAsins.has(o.asin));
  const unavailableCount = all.filter(o => !o.selectable || o.available === false).length;

  const waiting = variants.length === 0 && ageMs < 3 * 60 * 1000;     // twister not read yet
  const readingCount = [current, ...others].filter(r => r.reading).length;
  return {
    asin: product.asin,
    current, others, unavailableCount, alsoFollowed,
    pending: waiting || readingCount > 0,
    open: opts.open,
    detailsOpen: !!opts.detailsOpen,
    sig: `${variants.length}:${[current, ...others].filter(r => r.price !== null).length}:${readingCount}:${waiting ? 1 : 0}:${alsoFollowed.length}:${alsoFollowed.map(f => f.threshold ?? '').join(',')}`,
  };
}

// Products whose AliExpress equivalent is being looked up right now (see the product page).
const _aeLookups = new Set<number>();

// ── GET /ofertas — Public deals page ─────────────────────────────────────────
router.get('/ofertas', async (req: Request, res: Response) => {
  const rows = await db.execute(sql`
    SELECT
      p.id, p.asin, p.name, p.image_url AS "imageUrl", p.extra_images AS "extraImages", p.url,
      c.name AS "categoryName", c.slug AS "categorySlug",
      h.cur AS "currentPrice", h.mn AS "minPrice", h.mx AS "maxPrice",
      to_json(h.sp) AS "sparkline",
      p.is_on_sale AS "isOnSale",
      p.sale_tier  AS "saleTier",
      p.deal_score::float AS "dealScore",
      p.group_id AS "groupId"
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN LATERAL (
      SELECT (array_agg(price ORDER BY scraped_at DESC))[1]    AS cur,
             MIN(price)                                        AS mn,
             MAX(price)                                        AS mx,
             (array_agg(price ORDER BY scraped_at DESC))[1:20] AS sp
      FROM price_history WHERE product_id = p.id
    ) h ON TRUE
    WHERE p.is_public = TRUE AND p.is_active = TRUE AND p.is_available = TRUE AND p.is_on_sale = TRUE
    ORDER BY c.name ASC NULLS LAST, p.deal_score DESC NULLS LAST
  `);

  // One card per article: the sizes/colours of a group collapse into its best offer.
  const deals = collapseByGroup((rows.rows as any[])
    .filter(p => p.currentPrice)
    .map(p => ({
      ...p,
      amazonUrl: affiliateUrl(p.url),
      discountFromMax: p.maxPrice
        ? Math.round((1 - parseFloat(p.currentPrice) / parseFloat(p.maxPrice)) * 100)
        : 0,
      isAtLow: p.minPrice && parseFloat(p.currentPrice) <= parseFloat(p.minPrice) + 0.01,
      sparkline: Array.isArray(p.sparkline) ? p.sparkline.map(Number) : [],
      extraImages: (() => { try { return JSON.parse(p.extraImages ?? '[]'); } catch { return []; } })(),
    })));

  // Group by category; uncategorized goes last under "Otros"
  const groupMap = new Map<string, { name: string; slug: string | null; deals: any[] }>();
  for (const deal of deals) {
    const key = deal.categoryName ?? '__none__';
    if (!groupMap.has(key)) {
      groupMap.set(key, { name: deal.categoryName ?? 'Otros', slug: deal.categorySlug ?? null, deals: [] });
    }
    groupMap.get(key)!.deals.push(deal);
  }

  // Sort: on-sale first, then at-low, then by biggest discount from max
  const groups = [...groupMap.values()].map(g => ({
    ...g,
    deals: g.deals.sort((a, b) => {
      if (a.isOnSale && !b.isOnSale) return -1;
      if (!a.isOnSale && b.isOnSale) return 1;
      if (a.isAtLow && !b.isAtLow) return -1;
      if (!a.isAtLow && b.isAtLow) return 1;
      return b.discountFromMax - a.discountFromMax;
    }),
  }));

  res.render('deals', {
    groups,
    user: req.session.userId ? { email: req.session.userEmail } : null,
    isAdmin: isAdmin(req),
  });
});

// ── GET /c/:slug — Public category page ──────────────────────────────────────
router.get('/c/:slug', async (req: Request, res: Response) => {
  const slug = String(req.params.slug).toLowerCase();
  const admin = isAdmin(req);

  const catRow = await db.execute(sql`SELECT id, name, slug FROM categories WHERE slug = ${slug} LIMIT 1`);
  const cat = (catRow.rows as any[])[0];
  if (!cat) return res.status(404).render('404', { user: null });

  const rows = await db.execute(sql`
    SELECT
      p.id, p.asin, p.name, p.image_url AS "imageUrl", p.extra_images AS "extraImages", p.url,
      p.is_public AS "isPublic",
      h.cur AS "currentPrice", h.mn AS "minPrice", h.mx AS "maxPrice",
      to_json(h.sp) AS "sparkline",
      p.is_on_sale AS "isOnSale",
      p.sale_tier  AS "saleTier",
      p.deal_score::float AS "dealScore",
      p.group_id AS "groupId"
    FROM products p
    LEFT JOIN LATERAL (
      SELECT (array_agg(price ORDER BY scraped_at DESC))[1]    AS cur,
             MIN(price)                                        AS mn,
             MAX(price)                                        AS mx,
             (array_agg(price ORDER BY scraped_at DESC))[1:20] AS sp
      FROM price_history WHERE product_id = p.id
    ) h ON TRUE
    WHERE p.category_id = ${cat.id}
      AND p.is_active = TRUE AND p.is_available = TRUE
      AND (p.is_public = TRUE OR ${admin})
    ORDER BY p.is_on_sale DESC, p.is_public DESC, p.created_at DESC
  `);

  const deals = collapseByGroup((rows.rows as any[])
    .filter(p => p.currentPrice)
    .map(p => ({
      ...p,
      amazonUrl: affiliateUrl(p.url),
      discountFromMax: p.maxPrice
        ? Math.round((1 - parseFloat(p.currentPrice) / parseFloat(p.maxPrice)) * 100)
        : 0,
      isAtLow: p.minPrice && parseFloat(p.currentPrice) <= parseFloat(p.minPrice) + 0.01,
      sparkline: Array.isArray(p.sparkline) ? p.sparkline.map(Number) : [],
      extraImages: (() => { try { return JSON.parse(p.extraImages ?? '[]'); } catch { return []; } })(),
    })));

  res.render('category', { category: cat, deals, isAdmin: admin, user: { email: req.session.userEmail ?? '' } });
});

// ── GET /p/:asin — Canonical product page (public, single view for everyone) ───
// Same template renders for anon visitors, logged-in followers, and admin —
// admin tools and follower alerts panel show conditionally on top.
router.get('/p/:asin', async (req: Request, res: Response) => {
  const asin = String(req.params.asin).toUpperCase();
  const userId = req.session.userId ?? null;
  const adminUser = isAdmin(req);

  // Canonical row per ASIN: most price history wins (resolves legacy duplicates).
  // is_public is no longer a gate — it's a "featured in /ofertas" tag only.
  const rows = await db.execute(sql`
    SELECT p.*
    FROM products p
    WHERE p.asin = ${asin} AND p.is_active = TRUE
    ORDER BY (SELECT COUNT(*) FROM price_history ph WHERE ph.product_id = p.id) DESC
    LIMIT 1
  `);

  const product = (rows.rows as any[])[0];
  if (!product) {
    return res.status(404).render('404', { user: userId ? { email: req.session.userEmail } : null });
  }

  // Raised from 500 → 20000 so the chart's "Todo" range really shows all
  // history (a product checked hourly for 2 years = ~17500 rows). Payload
  // is just dates+prices so 20k floats ≈ 160 KB JSON, acceptable for the
  // product page given how rarely most products will have that much data.
  const history = await db
    .select()
    .from(priceHistory)
    .where(eq(priceHistory.productId, product.id))
    .orderBy(desc(priceHistory.scrapedAt))
    .limit(20000);

  // Just added, nothing scraped yet: show a "collecting information" screen instead of an empty page.
  const collecting = collectState({
    historyCount: history.length, createdAt: product.created_at,
    lastError: product.last_error, isAvailable: product.is_available, checked: !!product.last_checked_at,
  });
  if (collecting !== 'ready') {
    return res.render('public-product-collecting', {
      state: collecting,
      reason: unavailableText(product.last_error),
      follows: userId ? !!(await db.select({ id: userProducts.productId }).from(userProducts).where(and(eq(userProducts.userId, userId), eq(userProducts.productId, product.id))).limit(1))[0] : false,
      opciones: req.query.opciones === '1',
      product: { asin: product.asin, amazonUrl: affiliateUrl(product.url) },
      user: userId ? { email: req.session.userEmail } : null,
      isAdmin: adminUser,
      siteUrl: process.env.SITE_URL ?? 'http://localhost:3000',
    });
  }

  const prices = history.map(h => parseFloat(String(h.price)));
  const currentPrice = prices[0] ?? null;
  const minPrice = prices.length ? Math.min(...prices) : null;
  const maxPrice = prices.length ? Math.max(...prices) : null;

  // Follower alerts (only when logged in AND following)
  let userFollows = false;
  let userAlerts: any[] = [];
  if (userId) {
    const [follow] = await db.select().from(userProducts)
      .where(and(eq(userProducts.userId, userId), eq(userProducts.productId, product.id)))
      .limit(1);
    userFollows = !!follow;
    if (userFollows) {
      userAlerts = await db.select().from(alerts)
        .where(and(eq(alerts.productId, product.id), eq(alerts.userId, userId)));
    }
  }

  // Admin-only extras: categories list, owner info, view count
  let allCategories: any[] = [];
  let productOwner: { id: number; email: string } | null = null;
  let viewCount = 0;
  let productFollowers: Array<{ id: number; email: string }> = [];
  if (adminUser) {
    const [cats, ownerRows, viewRow] = await Promise.all([
      db.select().from(categories).orderBy(asc(categories.name)),
      product.created_by_user_id
        ? db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, product.created_by_user_id)).limit(1)
        : Promise.resolve([] as { id: number; email: string }[]),
      db.execute(sql`SELECT COALESCE(SUM(count),0) AS views FROM page_views WHERE path = ${'/p/' + product.asin}`),
    ]);
    allCategories = cats;
    productOwner = ownerRows[0] ?? null;
    viewCount = parseInt(String((viewRow.rows[0] as any)?.views ?? '0'), 10);
    productFollowers = (await db.execute(sql`
      SELECT u.id, u.email FROM user_products up JOIN users u ON u.id = up.user_id
      WHERE up.product_id = ${product.id} AND u.email != 'system@ojoalprecio.local' ORDER BY up.added_at`)).rows as any[];
  }

  // Map snake_case from raw SQL to camelCase the template expects
  const productView = {
    id:                   product.id,
    asin:                 product.asin,
    name:                 product.name,
    imageUrl:             product.image_url,
    extraImages:          product.extra_images,
    url:                  product.url,
    categoryId:           product.category_id,
    isActive:             product.is_active,
    isPublic:             product.is_public,
    isAvailable:          product.is_available,
    isOnSale:             product.is_on_sale,
    saleTier:             product.sale_tier,
    dealScore:            product.deal_score,
    wasPrice:             product.was_price,
    consecutiveFailures:  product.consecutive_failures,
    totalFailures:        product.total_failures,
    isFailed:             product.is_failed,
    lastError:            product.last_error,
    featureLock:          product.feature_lock,
    featuredAt:           product.featured_at,
    variantsJson:         product.variants_json,
    variantLabel:         product.variant_label,
    createdAt:            product.created_at,
    lastScrapedAt:        history[0]?.scrapedAt ?? null,
    minPriceDate:         minPriceSince(history, minPrice),
    amazonUrl:            affiliateUrl(product.url),
  };

  // For each variant ASIN we know about, look it up in our catalog so the
  // template can render an internal link if available, or just the label.
  let variantsView: Array<{ asin: string; label: string; selectable: boolean; inCatalog: boolean }> = [];
  try {
    const parsed: Array<{ asin: string; label: string; selectable: boolean }> =
      productView.variantsJson ? (JSON.parse(String(productView.variantsJson)) as Array<{ asin: string; label: string; selectable: boolean; self?: boolean }>).filter(v => !v.self && v.asin !== product.asin) : [];
    if (parsed.length) {
      const asins = parsed.map(v => v.asin);
      const known = await db.selectDistinct({ asin: products.asin }).from(products).where(inArray(products.asin, asins));
      const inDb = new Set(known.map(r => r.asin));
      variantsView = parsed.map(v => ({ ...v, inCatalog: inDb.has(v.asin) }));
    }
  } catch { /* malformed JSON — ignore */ }

  // ── Cross-marketplace banner (Amazon → AliExpress equivalent) ──────────
  // Cheap query against the cache. If there's a recent eligible match,
  // pass it down so the view can render "X € más barato en AliExpress".
  // Three states, each handled differently:
  //   1. Cache hit FRESH (<TTL_MS): use it, no API call.
  //   2. Cache hit STALE: use it, fire-and-forget refresh in background.
  //   3. Cache MISS: SYNCHRONOUSLY discover (block render up to 5s) so the
  //      banner appears on the very first visit instead of next reload.
  let aeEquivalent: {
    productId: string; title: string; imageUrl: string | null;
    promotionUrl: string | null; productUrl: string;
    salePrice: number; currency: string; pctCheaper: number; saving: number;
  } | null = null;

  const aeEqSelect = sql`
    SELECT e.ae_product_id AS "aeProductId", e.pct_cheaper::float AS "pctCheaper",
           e.ae_price_snapshot::float AS "aePrice", e.is_eligible AS "isEligible",
           e.checked_at AS "checkedAt",
           p.title, p.image_url AS "imageUrl", p.promotion_url AS "promotionUrl",
           p.product_url AS "productUrl", p.currency
    FROM amazon_ae_equivalents e
    LEFT JOIN aliexpress_products p ON p.product_id = e.ae_product_id
    WHERE e.amazon_product_id = ${productView.id}
  `;
  let aeEqRow = (await db.execute(aeEqSelect)).rows[0] as any | undefined;
  const TTL_MS = 24 * 60 * 60 * 1000;
  const SYNC_DISCOVERY_TIMEOUT_MS = 5000;
  const aeClient = getAliExpressClient();

  // STATE 3 — cache miss: look the equivalent up in the BACKGROUND. The page used to wait for it (up to 5 s,
  // 1.4-1.7 s measured) on the first visit of every product, which is the slowest thing a new product
  // does. Now the page renders at once and the banner shows from the next visit on. One lookup per product
  // at a time, so reloading does not pile up API calls.
  if (!aeEqRow && aeClient && currentPrice && productView.name && !_aeLookups.has(productView.id)) {
    _aeLookups.add(productView.id);
    void discoverAndPersistEquivalent(aeClient, productView.id, {
      title: productView.name,
      price: Number(currentPrice),
    }).catch((err: unknown) => console.warn(`[ae-equivalent] background discovery for product ${productView.id} failed: ${(err as Error).message}`))
      .finally(() => { _aeLookups.delete(productView.id); });
  }

  // STATE 2 — cache stale: fire-and-forget refresh. The user sees the stale
  // banner now; the next visit (or this one if the refresh is quick enough
  // to land before the next visit) sees the fresh result.
  const ageMs = aeEqRow ? (Date.now() - new Date(aeEqRow.checkedAt).getTime()) : Infinity;
  if (aeEqRow && ageMs > TTL_MS && aeClient && currentPrice && productView.name) {
    void discoverAndPersistEquivalent(aeClient, productView.id, {
      title: productView.name,
      price: Number(currentPrice),
    }).catch((err: unknown) => console.warn(`[ae-equivalent] background refresh for product ${productView.id} failed: ${(err as Error).message}`));
  }

  if (aeEqRow?.isEligible && aeEqRow.aeProductId && currentPrice) {
    aeEquivalent = {
      productId:    aeEqRow.aeProductId,
      title:        aeEqRow.title,
      imageUrl:     aeEqRow.imageUrl,
      promotionUrl: aeEqRow.promotionUrl,
      productUrl:   aeEqRow.productUrl,
      salePrice:    Number(aeEqRow.aePrice),
      currency:     aeEqRow.currency,
      pctCheaper:   Number(aeEqRow.pctCheaper),
      saving:       Number(currentPrice) - Number(aeEqRow.aePrice),
    };

    // Aggregate view counter for the banner. One row per
    // (amazon_product, day) regardless of traffic. Fire-and-forget.
    const today = new Date().toISOString().slice(0, 10);
    void db.execute(sql`
      INSERT INTO ae_nudge_views (amazon_product_id, day, count)
      VALUES (${productView.id}, ${today}, 1)
      ON CONFLICT (amazon_product_id, day) DO UPDATE SET count = ae_nudge_views.count + 1
    `).catch((err: unknown) => console.warn(`[ae-nudge-view] log failed: ${(err as Error).message}`));
  }

  // Admin-only diagnostic block — explains why the auto-banner is/isn't
  // showing for this product without making admin guess via /admin/aliexpress.
  let aeEquivalentDebug: {
    state: 'unchecked' | 'no-candidate' | 'ineligible' | 'eligible';
    aeProductId: string | null;
    aeTitle: string | null;
    aePrice: number | null;
    amazonPriceSnapshot: number | null;
    textScore: number | null;
    pctCheaper: number | null;
    isEligible: boolean;
    checkedAt: Date | null;
    ageMs: number;
    keywords: string;
  } | null = null;
  if (adminUser) {
    const keywords = productView.name ? extractBrandModel(productView.name) : '';
    if (!aeEqRow) {
      aeEquivalentDebug = {
        state: 'unchecked',
        aeProductId: null, aeTitle: null, aePrice: null, amazonPriceSnapshot: null,
        textScore: null, pctCheaper: null, isEligible: false,
        checkedAt: null, ageMs: Infinity, keywords,
      };
    } else {
      const state: 'no-candidate' | 'ineligible' | 'eligible' = !aeEqRow.aeProductId
        ? 'no-candidate' : aeEqRow.isEligible ? 'eligible' : 'ineligible';
      // Score / pct_cheaper aren't in the page-query SELECT — fetch them.
      const extraRows = await db.execute(sql`
        SELECT text_score::float AS "textScore", amazon_price_snapshot::float AS "amazonPriceSnapshot"
        FROM amazon_ae_equivalents WHERE amazon_product_id = ${productView.id}
      `);
      const extra = extraRows.rows[0] as any | undefined;
      aeEquivalentDebug = {
        state,
        aeProductId: aeEqRow.aeProductId ?? null,
        aeTitle:     aeEqRow.title       ?? null,
        aePrice:     aeEqRow.aePrice != null ? Number(aeEqRow.aePrice) : null,
        amazonPriceSnapshot: extra?.amazonPriceSnapshot ?? null,
        textScore:   extra?.textScore   ?? null,
        pctCheaper:  aeEqRow.pctCheaper != null ? Number(aeEqRow.pctCheaper) : null,
        isEligible:  !!aeEqRow.isEligible,
        checkedAt:   aeEqRow.checkedAt,
        ageMs:       ageMs,
        keywords,
      };
    }
  }

  // Option selector (Amazon-style rows of colour / size…), built from this page's own twister.
  let selector: ReturnType<typeof buildSelector> = null;
  try {
    const raw: RawVariant[] = product.variants_json ? JSON.parse(String(product.variants_json)) : [];
    const list = raw.filter(v => v && /^[A-Z0-9]{10}$/.test(v.asin));
    if (list.length) {
      const asins = [...new Set(list.map(v => v.asin))];
      const cat = await db.execute(sql`
        SELECT DISTINCT ON (p.asin) p.asin, p.is_available AS available,
          (SELECT price::float FROM price_history WHERE product_id = p.id ORDER BY scraped_at DESC LIMIT 1) AS price,
          ${userId ? sql`EXISTS (SELECT 1 FROM user_products up WHERE up.product_id = p.id AND up.user_id = ${userId})` : sql`FALSE`} AS followed
        FROM products p WHERE p.is_active = TRUE AND p.asin IN (${sql.join(asins.map(a => sql`${a}`), sql`, `)})
        ORDER BY p.asin, (SELECT COUNT(*) FROM price_history ph WHERE ph.product_id = p.id) DESC`);
      const byAsin = new Map<string, CatalogInfo>();
      for (const r of cat.rows as any[]) byAsin.set(r.asin, { price: r.price, available: r.available, followed: !!r.followed, inCatalog: true });
      selector = buildSelector(
        list, product.asin,
        a => byAsin.get(a) ?? { price: null, available: false, followed: false, inCatalog: false },
        product.variant_label ?? ownLabel(list, product.asin)?.label ?? null,
      );
    }
  } catch { /* malformed variants_json: no selector */ }

  const optionsView = userId ? await buildOptionsView(product, userId, { open: req.query.opciones === '1' }) : null;

  res.render('public-product', {
    options: optionsView,
    selector,
    product: productView,
    history,
    currentPrice,
    minPrice,
    maxPrice,
    siteUrl: process.env.SITE_URL ?? 'http://localhost:3000',
    user: userId ? { email: req.session.userEmail } : null,
    userFollows,
    userAlerts,
    isAdmin: adminUser,
    allCategories,
    productOwner,
    viewCount,
    productFollowers,
    variants: variantsView,
    aeEquivalent,
    aeEquivalentDebug,
    aeSearchKeywords: productView.name ? extractBrandModel(productView.name) : '',
  });
});

// ── GET /p/:asin/fragment/status — polled by the "collecting information" screen ──
// 204 while the first scrape is still running (htmx leaves the page alone); once the data is there
// (or the wait has run out) it asks htmx to reload the page, which then renders the real product.
router.get('/p/:asin/fragment/status', async (req: Request, res: Response) => {
  const asin = String(req.params.asin).toUpperCase();
  const rows = await db.execute(sql`
    SELECT p.created_at, p.last_error, p.is_available, (p.last_checked_at IS NOT NULL) AS checked,
      (SELECT COUNT(*) FROM price_history ph WHERE ph.product_id = p.id)::int AS n
    FROM products p WHERE p.asin = ${asin} AND p.is_active = TRUE
    ORDER BY n DESC LIMIT 1
  `);
  const p = (rows.rows as any[])[0];
  if (!p) return res.status(404).send('');
  const state = collectState({ historyCount: p.n, createdAt: p.created_at, lastError: p.last_error, isAvailable: p.is_available, checked: !!p.checked });
  if (pollAction(state, req.query.was === 'delayed' ? 'delayed' : 'working') === 'wait') return res.status(204).end();
  res.setHeader('HX-Refresh', 'true');
  return res.status(200).send('');
});

// ── GET /p/:asin/fragment/options — the options panel (polled right after adding a product) ──
router.get('/p/:asin/fragment/options', requireAuth, async (req: Request, res: Response) => {
  const asin = String(req.params.asin).toUpperCase();
  const rows = await db.execute(sql`
    SELECT p.* FROM products p WHERE p.asin = ${asin} AND p.is_active = TRUE
    ORDER BY (SELECT COUNT(*) FROM price_history ph WHERE ph.product_id = p.id) DESC LIMIT 1
  `);
  const product = (rows.rows as any[])[0];
  if (!product) return res.status(404).send('');
  const options = await buildOptionsView(product, req.session.userId!, {
    open: req.query.opciones === '1', detailsOpen: req.query.d === '1',
  });
  // Nothing the panel shows has changed since the page/fragment the browser has: leave it alone.
  if (typeof req.query.sig === 'string' && req.query.sig === options.sig) return res.status(204).end();
  res.render('partials/options-panel', { options });
});

// ── GET /p/:asin/fragment/price — HTML fragment of just the price card ────────
// Used by HTMX after an SSE "price-update" tells the browser something
// changed. Returns the same partial that public-product.ejs includes inline.
router.get('/p/:asin/fragment/price', async (req: Request, res: Response) => {
  const asin = String(req.params.asin).toUpperCase();
  const rows = await db.execute(sql`
    SELECT p.* FROM products p
    WHERE p.asin = ${asin} AND p.is_active = TRUE
    ORDER BY (SELECT COUNT(*) FROM price_history ph WHERE ph.product_id = p.id) DESC
    LIMIT 1
  `);
  const product = (rows.rows as any[])[0];
  if (!product) return res.status(404).send('');

  const history = await db.select().from(priceHistory)
    .where(eq(priceHistory.productId, product.id))
    .orderBy(desc(priceHistory.scrapedAt))
    .limit(500);

  const prices = history.map(h => parseFloat(String(h.price)));
  const currentPrice = prices[0] ?? null;
  const minPrice = prices.length ? Math.min(...prices) : null;
  const maxPrice = prices.length ? Math.max(...prices) : null;

  const productView = {
    asin:        product.asin,
    name:        product.name,
    imageUrl:    product.image_url,
    isAvailable: product.is_available,
    isOnSale:    product.is_on_sale,
    saleTier:    product.sale_tier,
    wasPrice:    product.was_price,
    createdAt:   product.created_at,
    lastScrapedAt: history[0]?.scrapedAt ?? null,
    minPriceDate:  minPriceSince(history, minPrice),
    amazonUrl:   affiliateUrl(product.url),
  };

  res.render('partials/price-stats', { product: productView, currentPrice, minPrice, maxPrice, history });
});

// ── GET /events/products/:asin — Server-Sent Events for live price updates ────
// Browser opens a long-lived text/event-stream connection. When the scheduler
// finishes scraping this ASIN it emits on productBus; the listener forwards
// the event down the wire and HTMX's SSE extension wakes up. Auto-reconnect
// is handled natively by EventSource, so Watchtower restarts are invisible.
router.get('/events/products/:asin', (req: Request, res: Response) => {
  const asin = String(req.params.asin).toUpperCase();

  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');  // disable nginx buffering if present
  res.flushHeaders();
  res.write('retry: 10000\n\n');              // browser reconnect delay 10s

  // Heartbeat every 25s so proxies / load balancers don't close the idle conn.
  const heartbeat = setInterval(() => { res.write(': ping\n\n'); }, 25_000);

  const unsubscribe = onScrapeUpdate(asin, () => {
    res.write(`event: price-update\ndata: ${JSON.stringify({ asin, at: Date.now() })}\n\n`);
  });

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
    res.end();
  });
});

export default router;
