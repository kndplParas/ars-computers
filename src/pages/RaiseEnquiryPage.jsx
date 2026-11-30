import { useEffect, useMemo } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import SiteHeader from '../components/SiteHeader'
import SiteFooter from '../components/SiteFooter'
import WhatsAppButton from '../components/WhatsAppButton'
import CustomerServiceRequestForm from '../components/CustomerServiceRequestForm'
import { SERVICE_CATEGORIES } from '../data/mockServiceRequests'
import '../App.css'

export default function RaiseEnquiryPage() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const rawCategoryParam = searchParams.get('category') || ''

  // Validate or fallback initial category
  const initialCategory = useMemo(() => {
    if (!rawCategoryParam) return 'Desktop Computer'
    const match = SERVICE_CATEGORIES.find(
      (cat) => cat.toLowerCase() === rawCategoryParam.toLowerCase()
    )
    return match || 'Desktop Computer'
  }, [rawCategoryParam])

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' })
    document.title = 'Raise a Service Enquiry | ARS Computers Bareilly'
  }, [])

  return (
    <div className="app-container" style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      <SiteHeader activeSection="services" />

      <main style={{ flex: 1, background: '#f8fafc', paddingBottom: '60px' }}>
        {/* Breadcrumb Navigation & Top Return Action */}
        <div className="section-container" style={{ paddingTop: '24px', paddingBottom: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
            <nav className="breadcrumbs" aria-label="Breadcrumbs" style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.85rem' }}>
              <Link to="/" className="breadcrumb-link" style={{ color: '#64748b', textDecoration: 'none' }}>
                Home
              </Link>
              <span className="breadcrumb-sep" style={{ color: '#cbd5e1' }}>/</span>
              <Link to="/#services" className="breadcrumb-link" style={{ color: '#64748b', textDecoration: 'none' }}>
                Services
              </Link>
              <span className="breadcrumb-sep" style={{ color: '#cbd5e1' }}>/</span>
              <span className="breadcrumb-current" aria-current="page" style={{ color: '#0284c7', fontWeight: 600 }}>
                Raise an Enquiry
              </span>
            </nav>

            <Link
              to="/#services"
              className="return-to-site-link"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '0.85rem',
                color: '#0369a1',
                textDecoration: 'none',
                fontWeight: 600,
                padding: '6px 12px',
                borderRadius: '6px',
                background: '#e0f2fe',
                transition: 'background 0.15s ease'
              }}
            >
              <span>←</span> Return to Services &amp; AMC
            </Link>
          </div>
        </div>

        {/* Service Enquiry Form Container */}
        <div className="section-container" style={{ paddingTop: '8px', paddingBottom: '24px' }}>
          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '16px', padding: '16px 20px', boxShadow: '0 4px 16px rgba(15, 23, 42, 0.04)' }}>
            <CustomerServiceRequestForm
              initialCategory={initialCategory}
              onCancel={() => navigate('/#services')}
            />
          </div>

          {/* Direct Assistance Card */}
          <div
            style={{
              marginTop: '28px',
              background: '#f1f5f9',
              border: '1px solid #cbd5e1',
              borderRadius: '12px',
              padding: '18px 24px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '16px'
            }}
          >
            <div>
              <div style={{ fontSize: '0.92rem', fontWeight: 700, color: '#0f172a', marginBottom: '4px' }}>
                Need immediate emergency hardware assistance?
              </div>
              <div style={{ fontSize: '0.82rem', color: '#64748b' }}>
                Reach our technical helpdesk directly: <strong>+91 94111 02706</strong> or visit our Bareilly showroom.
              </div>
            </div>
            <div style={{ display: 'flex', gap: '10px' }}>
              <Link
                to="/"
                className="btn-outline"
                style={{ fontSize: '0.84rem', padding: '8px 16px', textDecoration: 'none' }}
              >
                Explore Products
              </Link>
              <Link
                to="/#contact"
                className="btn-primary"
                style={{ fontSize: '0.84rem', padding: '8px 16px', textDecoration: 'none' }}
              >
                Contact Desk
              </Link>
            </div>
          </div>
        </div>
      </main>

      <SiteFooter />
      <WhatsAppButton />
    </div>
  )
}
