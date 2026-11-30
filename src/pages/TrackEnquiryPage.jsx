import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import SiteHeader from '../components/SiteHeader'
import SiteFooter from '../components/SiteFooter'
import WhatsAppButton from '../components/WhatsAppButton'
import EnquiryTrackingCard from '../components/EnquiryTrackingCard'
import '../App.css'

export default function TrackEnquiryPage() {
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' })
    document.title = 'Track Your Enquiry | ARS Computers Bareilly'
  }, [])

  return (
    <div className="app-container" style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      <SiteHeader activeSection="services" />

      <main style={{ flex: 1, background: '#f8fafc', paddingBottom: '60px' }}>
        {/* Breadcrumb Navigation & Top Return Action */}
        <div className="section-container" style={{ paddingTop: '24px', paddingBottom: '16px' }}>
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
                Track Your Enquiry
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

        {/* Dedicated Tracking Container (Focused and Centered) */}
        <div className="section-container" style={{ paddingTop: '8px', paddingBottom: '24px' }}>
          <div style={{ maxWidth: '540px', margin: '0 auto' }}>
            <div
              className="track-enquiry-card-wrapper"
              style={{
                background: '#ffffff',
                border: '1px solid #e2e8f0',
                borderRadius: '16px',
                padding: '20px',
                boxShadow: '0 8px 24px rgba(15, 23, 42, 0.05)'
              }}
            >
              <EnquiryTrackingCard />
            </div>

            {/* Quick Action Navigation */}
            <div
              style={{
                marginTop: '20px',
                padding: '14px 18px',
                background: '#ffffff',
                border: '1px solid #e2e8f0',
                borderRadius: '12px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '10px',
                fontSize: '0.84rem'
              }}
            >
              <span style={{ color: '#64748b' }}>
                Need to submit a new service or hardware request?
              </span>
              <Link
                to="/raise-enquiry"
                style={{
                  color: '#0284c7',
                  fontWeight: 600,
                  textDecoration: 'none',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px'
                }}
              >
                Raise an Enquiry &rarr;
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
