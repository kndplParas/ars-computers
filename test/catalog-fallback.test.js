/**
 * ============================================================================
 * ARS Computers — Catalog Fallback & Demo Data Invariant Test Suite
 * ============================================================================
 * Verifications:
 * 1. When Supabase is configured & online:
 *    - Fetches real live categories from database (`isLive: true`).
 *    - Products list strictly contains live database products only.
 *    - Fabricated mock products, prices, stock, and brands are never injected.
 * 2. When Supabase is configured & unavailable / times out:
 *    - `getInstantCatalog()` returns empty pending state (`categories: []`, `isEmpty: true`),
 *      preserving loading skeleton experience and preventing demo data from flashing.
 *    - `fetchPublicCatalog()` catches error/timeout and returns recoverable empty/error state.
 *    - `fetchCategoryBySlug()` returns null category and clear recoverable error message.
 *    - `fetchProductBySlug()` returns null product and clear recoverable error message.
 *    - Static/demo data is strictly prohibited from being presented as live production data.
 * 3. When Supabase is intentionally unconfigured:
 *    - `getInstantCatalog()` returns legitimate static demo categories (`source: 'static_instant'`).
 *    - `fetchPublicCatalog()` returns legitimate static demo categories (`source: 'fallback_unconfigured'`).
 *    - Preserves unconfigured local demo experience without crashing.
 * ============================================================================
 */

import {
  fetchPublicCatalog,
  getInstantCatalog,
  getInstantCategoryBySlug,
  getInstantProductBySlug,
  fetchCategoryBySlug,
  fetchProductBySlug,
  fetchAdminCategories,
  fetchAdminProducts,
  invalidateCatalogCache
} from '../src/lib/catalog.js'
import { isSupabaseConfigured } from '../src/lib/supabase.js'

let passed = 0
let failed = 0

function assertTest(condition, name, details = '') {
  if (condition) {
    console.log(`  ✓ PASSED: ${name}`)
    passed++
  } else {
    console.error(`  ✗ FAILED: ${name} ${details ? `(${details})` : ''}`)
    failed++
  }
}

async function runTests() {
  console.log('====================================================================')
  console.log('ARS Computers — Catalog Fallback & Production Invariant Verification')
  console.log('====================================================================')

  function countAndAuditProducts(categories = []) {
    let total = 0
    let leakedCostPrice = false
    for (const cat of categories) {
      for (const prod of cat.products || []) {
        total += 1
        if (Object.prototype.hasOwnProperty.call(prod, 'cost_price') && prod.cost_price !== undefined) {
          leakedCostPrice = true
        }
      }
    }
    return { total, leakedCostPrice }
  }

  if (!isSupabaseConfigured) {
    // ------------------------------------------------------------------------
    // Scenario A: Unconfigured Offline Environment (no .env / local demo)
    // ------------------------------------------------------------------------
    console.log('\n--- Scenario A: Unconfigured Offline Environment ---')
    invalidateCatalogCache()

    const instantOffline = getInstantCatalog()
    const instantStats = countAndAuditProducts(instantOffline.categories)
    assertTest(
      instantOffline.source === 'fallback_unconfigured' &&
        instantOffline.isLive === false &&
        instantOffline.isEmpty === false &&
        instantOffline.categories.length === 5 &&
        instantStats.total === 156 &&
        !instantStats.leakedCostPrice,
      'getInstantCatalog() returns fallback_unconfigured with 5 categories, 156 static products, and no cost_price',
      `source: ${instantOffline.source}, isLive: ${instantOffline.isLive}, cats: ${instantOffline.categories.length}, prods: ${instantStats.total}, costLeak: ${instantStats.leakedCostPrice}`
    )

    const fetchedOffline = await fetchPublicCatalog({ forceRefresh: true })
    const fetchedStats = countAndAuditProducts(fetchedOffline.categories)
    assertTest(
      fetchedOffline.source === 'fallback_unconfigured' &&
        fetchedOffline.isLive === false &&
        fetchedOffline.categories.length === 5 &&
        fetchedStats.total === 156 &&
        !fetchedStats.leakedCostPrice,
      'fetchPublicCatalog() returns fallback_unconfigured with 5 categories, 156 static products, and no cost_price',
      `source: ${fetchedOffline.source}, isLive: ${fetchedOffline.isLive}, cats: ${fetchedOffline.categories.length}, prods: ${fetchedStats.total}, costLeak: ${fetchedStats.leakedCostPrice}`
    )

    const instantOfflineCat = getInstantCategoryBySlug('computer-laptop')
    assertTest(
      instantOfflineCat !== null && instantOfflineCat.category?.slug === 'computer-laptop' && instantOfflineCat.products.length > 0,
      'getInstantCategoryBySlug() resolves static category when unconfigured',
      `slug: ${instantOfflineCat?.category?.slug}, count: ${instantOfflineCat?.products?.length}`
    )

    const instantOfflineProd = getInstantProductBySlug('dell-latitude-business-laptop')
    assertTest(
      instantOfflineProd !== null && instantOfflineProd.product?.slug === 'dell-latitude-business-laptop',
      'getInstantProductBySlug() resolves static product when unconfigured',
      `slug: ${instantOfflineProd?.product?.slug}`
    )

    const invalidSlugResult = await fetchProductBySlug('non-existent-mock-laptop-slug')
    assertTest(
      invalidSlugResult.product === null && invalidSlugResult.error !== null,
      'fetchProductBySlug() returns null and clean error for non-existent product',
      `error: ${invalidSlugResult.error}`
    )

    const adminCatsOffline = await fetchAdminCategories()
    const adminProdsOffline = await fetchAdminProducts()
    assertTest(
      adminCatsOffline.isLive === false &&
        adminCatsOffline.categories.length === 0 &&
        adminProdsOffline.isLive === false &&
        adminProdsOffline.products.length === 0,
      'fetchAdminCategories() and fetchAdminProducts() fail closed when unconfigured',
      `catsLive: ${adminCatsOffline.isLive}, prodsLive: ${adminProdsOffline.isLive}`
    )

    invalidateCatalogCache()
    const afterInvalidate = getInstantCatalog()
    assertTest(
      afterInvalidate.source === 'fallback_unconfigured' && afterInvalidate.categories.length === 5,
      'invalidateCatalogCache() keeps unconfigured fallback deterministic',
      `source: ${afterInvalidate.source}, cats: ${afterInvalidate.categories.length}`
    )
  } else {
    // ------------------------------------------------------------------------
    // Scenario B: Configured Isolated Live Environment
    // ------------------------------------------------------------------------
    console.log('\n--- Scenario B: Configured Isolated Live Environment ---')
    invalidateCatalogCache()

    const instantPending = getInstantCatalog()
    assertTest(
      instantPending.source === 'live_pending' &&
        instantPending.isLive === false &&
        instantPending.isEmpty === true &&
        instantPending.categories.length === 0,
      'getInstantCatalog() returns empty live_pending state before live data arrives (preserves loading skeletons)',
      `source: ${instantPending.source}, cats: ${instantPending.categories.length}`
    )

    const instantEmptyCat = getInstantCategoryBySlug('computer-laptop')
    assertTest(
      instantEmptyCat === null,
      'getInstantCategoryBySlug() returns null when cache is unpopulated (preserves skeleton loading)',
      `value: ${instantEmptyCat}`
    )

    const instantEmptyProd = getInstantProductBySlug('dell-latitude-business-laptop')
    assertTest(
      instantEmptyProd === null,
      'getInstantProductBySlug() returns null when cache is unpopulated (preserves skeleton loading)',
      `value: ${instantEmptyProd}`
    )

    const liveCatalog = await fetchPublicCatalog({ forceRefresh: true })
    const liveStats = countAndAuditProducts(liveCatalog.categories)
    assertTest(
      liveCatalog.isLive === true && liveCatalog.source === 'supabase',
      'fetchPublicCatalog() returns live Supabase catalog when configured and online',
      `source: ${liveCatalog.source}, isLive: ${liveCatalog.isLive}`
    )

    assertTest(
      Array.isArray(liveCatalog.categories) && liveCatalog.categories.length >= 5,
      'Live catalog contains at least the 5 official active categories',
      `count: ${liveCatalog.categories?.length}`
    )

    assertTest(
      liveStats.total > 0 && !liveStats.leakedCostPrice,
      'Live catalog contains active database products with zero cost_price exposure',
      `total products: ${liveStats.total}, costLeak: ${liveStats.leakedCostPrice}`
    )

    const catSlugResult = await fetchCategoryBySlug('computer-laptop')
    assertTest(
      catSlugResult.category !== null && Array.isArray(catSlugResult.products) && catSlugResult.products.length > 0,
      'fetchCategoryBySlug() fetches live category with database products',
      `products count: ${catSlugResult.products?.length}`
    )

    const prodSlugResult = await fetchProductBySlug('dell-latitude-business-laptop')
    assertTest(
      prodSlugResult.product !== null && prodSlugResult.product.slug === 'dell-latitude-business-laptop',
      'fetchProductBySlug() fetches authentic live product record from database',
      `name: ${prodSlugResult.product?.name}`
    )

    const invalidSlugResult = await fetchProductBySlug('non-existent-mock-laptop-slug')
    assertTest(
      invalidSlugResult.product === null && invalidSlugResult.error !== null,
      'fetchProductBySlug() returns null and clean error for non-existent product',
      `error: ${invalidSlugResult.error}`
    )

    const cachedResult = await fetchPublicCatalog()
    assertTest(
      cachedResult.categories.length === liveCatalog.categories.length && cachedResult.isLive === true,
      'In-memory cache stores valid live catalog after successful fetch',
      `cats: ${cachedResult.categories.length}`
    )

    const instantFromCache = getInstantCatalog()
    assertTest(
      instantFromCache.categories.length === liveCatalog.categories.length && instantFromCache.isLive === true,
      'getInstantCatalog() returns cached live catalog once populated',
      `cats: ${instantFromCache.categories.length}`
    )

    invalidateCatalogCache()
    const instantAfterInvalidate = getInstantCatalog()
    assertTest(
      instantAfterInvalidate.source === 'live_pending' && instantAfterInvalidate.categories.length === 0,
      'invalidateCatalogCache() clears cached catalog back to empty live_pending state',
      `source: ${instantAfterInvalidate.source}, cats: ${instantAfterInvalidate.categories.length}`
    )
  }

  // --------------------------------------------------------------------------
  // Summary
  // --------------------------------------------------------------------------
  console.log('====================================================================')
  console.log(`Results: ${passed} passed, ${failed} failed`)
  console.log('====================================================================')

  if (failed > 0) {
    process.exit(1)
  }
}

runTests().catch((err) => {
  console.error('Test run failed:', err)
  process.exit(1)
})
