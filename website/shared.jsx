// Shared marketing-site components: Nav, Footer, page hero, content blocks.

const Nav = ({ current = 'home' }) => (
  <nav className="nav">
    <div className="container nav-inner">
      <a href="/index.html" className="brand">
        <img src="/assets/img/logo-mark.svg" alt="" className="brand-mark" width="22" height="22"/>
        <span>PRODUCTION&nbsp;AIO</span>
      </a>
      <div className="nav-links">
        <a href="/index.html" className={current === 'home' ? 'active' : ''}>Overview</a>
        <a href="/features.html" className={current === 'features' ? 'active' : ''}>Features</a>
        <a href="/pricing.html" className={current === 'pricing' ? 'active' : ''}>Pricing</a>
        <a href="/docs.html" className={current === 'docs' ? 'active' : ''}>Docs</a>
      </div>
      <div className="nav-cta">
        <a href="https://app.productionaio.com" className="btn btn-ghost" style={{height: 28, fontSize: 12.5}}>
          Sign in
        </a>
        <a href="/download.html" className="btn btn-primary" style={{height: 28, fontSize: 12.5}}>
          Download
        </a>
      </div>
    </div>
  </nav>
);

const Footer = () => {
  const [version, setVersion] = React.useState('');
  React.useEffect(() => {
    fetch('https://updates.productionaio.com/latest-mac.yml')
      .then(r => r.text())
      .then(yml => {
        const v = yml.match(/^version:\s*(.+)$/m)?.[1]?.trim();
        if (v) setVersion(`v${v}`);
      })
      .catch(() => {});
  }, []);

  return (
    <footer className="footer">
      <div className="container">
        <div className="footer-grid">
          <div className="footer-col">
            <div className="brand" style={{marginBottom: 16}}>
              <img src="/assets/img/logo-mark.svg" alt="" className="brand-mark" width="22" height="22"/>
              <span>PRODUCTION&nbsp;AIO</span>
            </div>
            <p style={{
              color: 'var(--fg-muted)', fontSize: 13.5, lineHeight: 1.6,
              margin: 0, maxWidth: '34ch'
            }}>
              One console for every piece of gear in your AV booth. Built for small productions, churches, and venues that don't have a six-figure rack.
            </p>
          </div>
          <div className="footer-col">
            <h4>Product</h4>
            <ul>
              <li><a href="/features.html">Features</a></li>
              <li><a href="/pricing.html">Pricing</a></li>
              <li><a href="/download.html">Download</a></li>
            </ul>
          </div>
          <div className="footer-col">
            <h4>Resources</h4>
            <ul>
              <li><a href="/docs.html">Documentation</a></li>
              <li><a href="/docs.html#getting-started">Quick Start</a></li>
              <li><a href="/docs.html#integrations">Integrations</a></li>
              <li><a href="/docs.html#troubleshooting">Troubleshooting</a></li>
            </ul>
          </div>
          <div className="footer-col">
            <h4>Account</h4>
            <ul>
              <li><a href="https://app.productionaio.com">My Account</a></li>
              <li><a href="https://app.productionaio.com">Sign in</a></li>
              <li><a href="/download.html">Download</a></li>
            </ul>
          </div>
          <div className="footer-col">
            <h4>Contact</h4>
            <ul>
              <li><a href="https://calendly.com/admin-maybeimdreaming/productionaio-discovery-call">Book a call</a></li>
              <li><a href="mailto:admin@maybeimdreaming.com">Email us</a></li>
            </ul>
          </div>
        </div>
        <div className="footer-bottom">
          <span>© 2026 PRODUCTION AIO{version ? ` · ${version}` : ''}</span>
          <div className="footer-status">
            <span className="status-dot ok">RELAY ONLINE</span>
            {version && <span className="status-dot ok">{version} STABLE</span>}
          </div>
        </div>
        <div style={{
          paddingTop: 24, textAlign: 'center',
          fontFamily: 'var(--mono)', fontSize: 11,
          color: 'var(--fg-dim)', letterSpacing: '0.04em'
        }}>
          Powered by Maybe Im Dreaming
        </div>
      </div>
    </footer>
  );
};

// Page hero used on sub-pages
const PageHero = ({ eyebrow, title, sub, children }) => (
  <section style={{padding: '72px 0 48px', borderBottom: '1px solid var(--line)'}}>
    <div className="container">
      <div className="section-eyebrow"><span className="label">{eyebrow}</span></div>
      <h1 style={{
        fontSize: 'clamp(36px, 5vw, 56px)', lineHeight: 1.05,
        letterSpacing: '-0.025em', fontWeight: 500, margin: '8px 0 20px',
        textWrap: 'balance', maxWidth: '18ch'
      }}>{title}</h1>
      {sub && <p style={{
        fontSize: 17, color: 'var(--fg-muted)', margin: 0,
        maxWidth: '60ch', textWrap: 'pretty'
      }}>{sub}</p>}
      {children}
    </div>
  </section>
);

window.Nav = Nav;
window.Footer = Footer;
window.PageHero = PageHero;
