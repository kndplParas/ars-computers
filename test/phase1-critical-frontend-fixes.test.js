import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test('F-01: AdminDataProvider exports regularCustomers, createRegularCustomer, and loadAdminCustomers', () => {
  const src = read('src/context/AdminDataProvider.jsx')
  assert.match(src, /const regularCustomers = isLiveDatabase \? liveCustomers : demoCustomers/)
  const valueStart = src.indexOf('const value = {')
  assert.notEqual(valueStart, -1, 'AdminDataProvider value object must exist')
  const valueBlock = src.slice(valueStart, src.indexOf('return (', valueStart))
  assert.match(valueBlock, /\bregularCustomers\b/, 'value must expose regularCustomers')
  assert.match(valueBlock, /\bcreateRegularCustomer\b/, 'value must expose createRegularCustomer')
  assert.match(valueBlock, /\bloadAdminCustomers\b/, 'value must expose loadAdminCustomers')
  assert.match(valueBlock, /\bisLoadingCustomers\b/, 'value must expose isLoadingCustomers')
  assert.match(valueBlock, /\bcustomersError\b/, 'value must expose customersError')
})

test('F-02: AdminCategoriesPage uses live category mutators (addCategory, updateCategory, toggleCategoryActive) instead of setCategories', () => {
  const src = read('src/pages/admin/AdminCategoriesPage.jsx')
  assert.doesNotMatch(src, /\bsetCategories\b/, 'AdminCategoriesPage must not bypass Supabase via setCategories')
  assert.match(src, /\baddCategory\b/)
  assert.match(src, /\bupdateCategory\b/)
  assert.match(src, /\btoggleCategoryActive\b/)
  assert.match(src, /await updateCategory\(editingCategory\.id,/)
  assert.match(src, /await addCategory\(newCategory\)/)
  assert.match(src, /await toggleCategoryActive\(deactivateTarget\.id\)/)
  assert.match(src, /await toggleCategoryActive\(category\.id\)/)
  assert.doesNotMatch(src, /newCategory\.products\s*=\s*\[\]\s*\n\s*await addCategory/, 'Live payload must not attach non-column products property')
  const catalogSrc = read('src/lib/catalog.js')
  const adminCatStart = catalogSrc.indexOf('export async function fetchAdminCategories()')
  const adminCatBlock = catalogSrc.slice(adminCatStart, adminCatStart + 600)
  assert.doesNotMatch(adminCatBlock, /\.eq\(['"]is_active['"],\s*true\)/, 'fetchAdminCategories must include inactive categories so admins can reactivate them')
  const pubCatStart = catalogSrc.indexOf('export async function fetchPublicCatalog')
  const pubCatBlock = catalogSrc.slice(pubCatStart, pubCatStart + 1200)
  assert.match(pubCatBlock, /\.eq\(['"]is_active['"],\s*true\)/, 'fetchPublicCatalog must still filter active categories only')
  const adminProductsSrc = read('src/pages/admin/AdminProductsPage.jsx')
  assert.match(adminProductsSrc, /cat\.is_active !== false \|\| \(editingProduct/, 'AdminProductsPage must exclude deactivated categories when creating new products')
})

test('F-06: EditOrderModal resolves catalog product price from price with selling_price fallback', () => {
  const src = read('src/components/admin/EditOrderModal.jsx')
  assert.match(src, /Number\(selected\.price \?\? selected\.selling_price \?\? 0\)/)
  assert.match(src, /Number\(p\.price \?\? p\.selling_price \?\? 0\)/)
  assert.doesNotMatch(src, /Number\(selected\.selling_price\)/)
  assert.doesNotMatch(src, /Number\(p\.selling_price \|\| 0\)/)
})

test('F-07: InvoiceChallanPrintModal defers Reprint Latest until React commits selectedVersionNumber === null', () => {
  const src = read('src/components/admin/InvoiceChallanPrintModal.jsx')
  assert.match(src, /pendingLatestPrintRef\s*=\s*useRef\(false\)/)
  assert.match(src, /if \(selectedVersionNumber !== null\) \{\s*pendingLatestPrintRef\.current = true\s*setSelectedVersionNumber\(null\)\s*return\s*\}/)
  assert.match(src, /if \(isOpen && docId && pendingLatestPrintRef\.current && selectedVersionNumber === null\)/)
  assert.match(src, /executePrintNow\(\)/)
})

test('F-08: ProductDetailsPage avoids render-time state mutations and direct product object mutation', () => {
  const src = read('src/pages/ProductDetailsPage.jsx')
  assert.doesNotMatch(src, /\bprevSlug\b/, 'prevSlug render-time setState pattern must be removed')
  assert.doesNotMatch(src, /product\.selectedVariant\s*=/, 'Must not mutate product state directly')
  assert.doesNotMatch(src, /product\.currentSpec\s*=/, 'Must not mutate product state directly')
  assert.match(src, /const product = useMemo\(/)
  assert.match(src, /<WhatsAppButton[\s\S]*product=\{product\}/)
  assert.match(src, /onClick=\{\(\) => toggle\(product, category\)\}/)
})
