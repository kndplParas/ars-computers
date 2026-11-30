import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

test('Suite 1: Service Navbar Dropdown with 3 options in SiteHeader.jsx', async (t) => {
  const headerPath = path.resolve('src/components/SiteHeader.jsx')
  assert.ok(fs.existsSync(headerPath), 'SiteHeader.jsx must exist')
  const headerCode = fs.readFileSync(headerPath, 'utf8')

  await t.test('Desktop navigation includes Service dropdown with hover and click state', () => {
    assert.match(headerCode, /isServiceDropdownOpen/i)
    assert.match(headerCode, /serviceDropdownRef/i)
    assert.match(headerCode, /onMouseEnter/i)
    assert.match(headerCode, /onMouseLeave/i)
    assert.match(headerCode, /Service/i)
  })

  await t.test('Desktop dropdown contains all three required items', () => {
    assert.match(headerCode, /Our Services/i)
    assert.match(headerCode, /Raise an Enquiry/i)
    assert.match(headerCode, /Track Your Enquiry/i)
    assert.match(headerCode, /\/raise-enquiry/i)
    assert.match(headerCode, /\/track-enquiry/i)
    assert.match(headerCode, /handleNavClick\('services'\)/i)
  })

  await t.test('Mobile navigation drawer includes expandable Service group with all three items', () => {
    assert.match(headerCode, /mobileServicesOpen/i)
    assert.match(headerCode, /setMobileServicesOpen/i)
    assert.match(headerCode, /Our Services/i)
    assert.match(headerCode, /Raise an Enquiry/i)
    assert.match(headerCode, /Track Your Enquiry/i)
  })

  await t.test('Click outside closes the Service dropdown', () => {
    assert.match(headerCode, /serviceDropdownRef\.current\.contains\(event\.target\)/i)
    assert.match(headerCode, /setIsServiceDropdownOpen\(false\)/i)
  })
})

test('Suite 2: Simplified Raise an Enquiry Page', async (t) => {
  const pagePath = path.resolve('src/pages/RaiseEnquiryPage.jsx')
  assert.ok(fs.existsSync(pagePath), 'RaiseEnquiryPage.jsx must exist')
  const pageCode = fs.readFileSync(pagePath, 'utf8')

  await t.test('Introductory hero section, badge, and highlights are removed', () => {
    assert.ok(!pageCode.includes('CUSTOMER SERVICE &amp; HARDWARE SUPPORT') && !pageCode.includes('CUSTOMER SERVICE & HARDWARE SUPPORT'), 'Must not contain introductory badge')
    assert.ok(!pageCode.includes('enquiry-page-hero'), 'Must not contain enquiry-page-hero')
    assert.ok(!pageCode.includes('Certified Engineers'), 'Must not contain Certified Engineers highlight')
    assert.ok(!pageCode.includes('In-Shop &amp; On-Site') && !pageCode.includes('In-Shop & On-Site'), 'Must not contain In-Shop & On-Site highlight')
    assert.ok(!pageCode.includes('Real-Time Tracking'), 'Must not contain Real-Time Tracking highlight')
  })

  await t.test('Page preserves full CustomerServiceRequestForm component and return link', () => {
    assert.match(pageCode, /import CustomerServiceRequestForm from '\.\.\/components\/CustomerServiceRequestForm'/i)
    assert.match(pageCode, /<CustomerServiceRequestForm/i)
    assert.match(pageCode, /Return to Services &amp; AMC|Return to Services & AMC/i)
  })

  await t.test('App.jsx registers /raise-enquiry route', () => {
    const appPath = path.resolve('src/App.jsx')
    const appCode = fs.readFileSync(appPath, 'utf8')
    assert.match(appCode, /RaiseEnquiryPage/i)
    assert.match(appCode, /path="\/raise-enquiry"/i)
  })
})

test('Suite 3: Dedicated Track Your Enquiry Page & Routing', async (t) => {
  const pagePath = path.resolve('src/pages/TrackEnquiryPage.jsx')
  assert.ok(fs.existsSync(pagePath), 'TrackEnquiryPage.jsx must exist')
  const pageCode = fs.readFileSync(pagePath, 'utf8')

  await t.test('Page hosts EnquiryTrackingCard', () => {
    assert.match(pageCode, /import EnquiryTrackingCard from '\.\.\/components\/EnquiryTrackingCard'/i)
    assert.match(pageCode, /<EnquiryTrackingCard/i)
  })

  await t.test('Page does NOT display service enquiry form or unrelated marketing sections', () => {
    assert.ok(!pageCode.includes('CustomerServiceRequestForm'), 'Must not import CustomerServiceRequestForm')
    assert.ok(!pageCode.includes('services-grid'), 'Must not contain services-grid')
  })

  await t.test('App.jsx registers /track-enquiry and aliases', () => {
    const appPath = path.resolve('src/App.jsx')
    const appCode = fs.readFileSync(appPath, 'utf8')
    assert.match(appCode, /TrackEnquiryPage/i)
    assert.match(appCode, /path="\/track-enquiry"/i)
    assert.match(appCode, /path="\/track"/i)
  })
})

test('Suite 4: Clean Homepage (Neither Form Embedded)', async (t) => {
  const homePath = path.resolve('src/pages/CustomerHomePage.jsx')
  const homeCode = fs.readFileSync(homePath, 'utf8')

  await t.test('Homepage no longer embeds CustomerServiceRequestForm or EnquiryTrackingCard', () => {
    assert.ok(!homeCode.includes('<CustomerServiceRequestForm'), 'Must not embed CustomerServiceRequestForm')
    assert.ok(!homeCode.includes('<EnquiryTrackingCard'), 'Must not embed EnquiryTrackingCard')
    assert.ok(!homeCode.includes("import CustomerServiceRequestForm"), 'Must not import CustomerServiceRequestForm')
    assert.ok(!homeCode.includes("import EnquiryTrackingCard"), 'Must not import EnquiryTrackingCard')
  })

  await t.test('Homepage directly displays services grid and action buttons', () => {
    assert.match(homeCode, /id="services-grid"/i)
    assert.match(homeCode, /navigate\('\/raise-enquiry'\)/i)
    assert.match(homeCode, /navigate\('\/track-enquiry'\)/i)
  })
})

test('Suite 5: Admin Panel New Enquiry & Form Preservation', async () => {
  const adminModalPath = path.resolve('src/components/admin/CreateEnquiryModal.jsx')
  const formPath = path.resolve('src/components/CustomerServiceRequestForm.jsx')
  const trackingPath = path.resolve('src/components/EnquiryTrackingCard.jsx')

  assert.ok(fs.existsSync(adminModalPath), 'CreateEnquiryModal.jsx must exist unchanged')
  assert.ok(fs.existsSync(formPath), 'CustomerServiceRequestForm.jsx must exist with all fields intact')
  assert.ok(fs.existsSync(trackingPath), 'EnquiryTrackingCard.jsx must exist with all tracking flow intact')

  const formCode = fs.readFileSync(formPath, 'utf8')
  assert.match(formCode, /sr-customer-name/i)
  assert.match(formCode, /sr-mobile-number/i)
  assert.match(formCode, /create_customer_enquiry/i)

  const trackingCode = fs.readFileSync(trackingPath, 'utf8')
  assert.match(trackingCode, /verifyCode/i)
  assert.match(trackingCode, /requestCode/i)
  assert.match(trackingCode, /tracking-otp-input/i)
})
