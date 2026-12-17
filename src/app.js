const fs = require('fs');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const bookingPage = require('./bookingPage');
const { resolveReferrer } = require('./utils/referrals');
const cors = require('cors');
const morgan = require('morgan');

const resolveOrganization = require('./middleware/organization');
const { requireAuth } = require('./middleware/auth');
const { blockPastDue, requirePro, enforceLimit } = require('./middleware/plan');
const errorHandler = require('./middleware/errorHandler');

const healthRoutes = require('./routes/health');
const organizationRoutes = require('./routes/organizations');
const authRoutes = require('./routes/auth');
const authPublicRoutes = require('./routes/authPublic');
const signupRoutes = require('./routes/signup');
const customersRoutes = require('./routes/customers');
const jobsRoutes = require('./routes/jobs');
const settingsRoutes = require('./routes/settings');
const invoicesRoutes = require('./routes/invoices');
const quotesRoutes = require('./routes/quotes');
const reportsRoutes = require('./routes/reports');
const publicRoutes = require('./routes/public');
const systemRoutes = require('./routes/system');
const systemAuthRoutes = require('./routes/systemAuth');
const billingRoutes = require('./routes/billing');
const stripeWebhookRoutes = require('./routes/stripeWebhook');
const onboardingRoutes = require('./routes/onboarding');
const bookingRequestsRoutes = require('./routes/bookingRequests');
const supportRoutes = require('./routes/support');
const teamMessagesRoutes = require('./routes/teamMessages');
const noticesRoutes = require('./routes/notices');
const { getSystemSettings } = require('./utils/systemSettings');
const { getPublicPricing, applyPricingTokens } = require('./utils/pricing');
const { query } = require('./config/db');
const { RESERVED_SLUGS } = require('./utils/slug');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const app = express();

app.set('trust proxy', 1);

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.CORS_ORIGIN || '*' }));
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));

// Stripe webhook needs the raw body for signature verification, so mount it
// before express.json() which would consume the body as parsed JSON.
app.use('/api/webhooks/stripe', stripeWebhookRoutes);

app.use(express.json());

app.use('/health', healthRoutes);
// Build identifier — used by the client to detect deploys mid-session.
const SERVER_VERSION = process.env.RAILWAY_GIT_COMMIT_SHA
  || process.env.GIT_COMMIT
  || Date.now().toString();
app.get('/api/version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ version: SERVER_VERSION });
});

app.use('/api/public', publicRoutes);
app.use('/api/system', systemAuthRoutes);
app.use('/api/system', systemRoutes);
app.use('/api/signup', signupRoutes);
app.use('/api/organizations', organizationRoutes);
app.use('/api/auth', authPublicRoutes);
app.use('/api/auth', resolveOrganization, authRoutes);
app.use('/api/customers', resolveOrganization, requireAuth, blockPastDue, enforceLimit('customers'), customersRoutes);
app.use('/api/jobs', resolveOrganization, requireAuth, blockPastDue, enforceLimit('jobs'), jobsRoutes);
app.use('/api/settings', resolveOrganization, requireAuth, blockPastDue, settingsRoutes);
// Invoicing is part of the Free plan: "free for your first five customers"
// has to include getting paid by them. The Free limits (5 customers, 20 jobs)
// are what bring an account to Pro; reports and team members stay Pro.
app.use('/api/invoices', resolveOrganization, requireAuth, blockPastDue, invoicesRoutes);
app.use('/api/quotes', resolveOrganization, requireAuth, blockPastDue, quotesRoutes);
app.use('/api/reports', resolveOrganization, requireAuth, requirePro('reports'), reportsRoutes);
app.use('/api/billing', resolveOrganization, requireAuth, billingRoutes);
app.use('/api/onboarding', resolveOrganization, requireAuth, onboardingRoutes);
app.use('/api/booking-requests', resolveOrganization, requireAuth, bookingRequestsRoutes);
app.use('/api/support', resolveOrganization, requireAuth, supportRoutes);
app.use('/api/team-messages', resolveOrganization, requireAuth, teamMessagesRoutes);
app.use('/api/notices', resolveOrganization, requireAuth, blockPastDue, noticesRoutes);

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Read the shell once; inject tracking scripts at request time so staff
// can change the Meta Pixel ID or GA4 Measurement ID from the System
// page without redeploying.
//
// `npm run build` emits index.built.html, which loads precompiled JS instead
// of shipping @babel/standalone (~2.8MB) and compiling 12k lines of JSX in the
// browser on every load. Fall back to the source index.html when the build
// hasn't run (fresh clone, local dev) so the app still works, just slower.
const BUILT_INDEX = path.join(PUBLIC_DIR, 'index.built.html');
const SOURCE_INDEX = path.join(PUBLIC_DIR, 'index.html');
const USING_BUILT_INDEX = fs.existsSync(BUILT_INDEX);
const RAW_INDEX_HTML = fs.readFileSync(USING_BUILT_INDEX ? BUILT_INDEX : SOURCE_INDEX, 'utf8');
if (!USING_BUILT_INDEX) {
  console.warn('[app] public/index.built.html not found — serving the in-browser Babel build. Run `npm run build` for the fast path.');
}

// Consent-gated analytics/advertising loader (CIPA / prior-consent model).
//
// The Meta Pixel and GA4 are the exact technologies targeted by the CIPA
// "wiretapping" suits, so we must NOT let them fire until the visitor has
// affirmatively accepted. This injects a small vanilla-JS manager that:
//   - loads the trackers immediately if consent was granted on a prior visit
//   - loads nothing if consent was declined
//   - otherwise shows a bottom banner and only loads them after Accept
// The pixel/GA4 IDs are still configurable from the System page; we just
// gate when their code runs. Returns '' when neither ID is set — no
// trackers means no consent banner is needed.
function consentAndTrackingScript(pixelId, ga4Id) {
  if (!pixelId && !ga4Id) return '';
  // JSON.stringify yields a quoted JS string literal or `null`, which is
  // both XSS-safe inside the <script> and the exact runtime value we want.
  const pixelLiteral = JSON.stringify(pixelId || null);
  const ga4Literal = JSON.stringify(ga4Id || null);
  return `
<!-- Consent-gated analytics (CIPA prior-consent) -->
<script>
(function () {
  var PIXEL_ID = ${pixelLiteral};
  var GA4_ID = ${ga4Literal};
  var KEY = 'fm_consent';

  function loadMetaPixel(id) {
    if (!id || window.fbq) return;
    !function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
    fbq('init', id);
    fbq('track', 'PageView');
  }
  function loadGA4(id) {
    if (!id || window.__fmGa4Loaded) return;
    window.__fmGa4Loaded = true;
    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id);
    document.head.appendChild(s);
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { dataLayer.push(arguments); };
    gtag('js', new Date());
    gtag('config', id);
  }
  function loadAll() { loadMetaPixel(PIXEL_ID); loadGA4(GA4_ID); }

  function getConsent() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function setConsent(v) { try { localStorage.setItem(KEY, v); } catch (e) {} }

  function showBanner() {
    if (document.getElementById('fm-consent')) return;
    var bar = document.createElement('div');
    bar.id = 'fm-consent';
    bar.setAttribute('role', 'dialog');
    bar.setAttribute('aria-live', 'polite');
    bar.setAttribute('aria-label', 'Cookie and tracking consent');
    bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:#1f2937;color:#f9fafb;padding:16px 20px;box-shadow:0 -2px 12px rgba(0,0,0,.25);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif';
    bar.innerHTML =
      '<div style="max-width:1000px;margin:0 auto;display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px;justify-content:space-between">' +
        '<div style="flex:1 1 320px;min-width:240px">We use cookies and similar tracking technologies for analytics and advertising. These do not run until you accept. See our ' +
          '<a href="/privacy" style="color:#93c5fd;text-decoration:underline">Privacy Policy</a>.</div>' +
        '<div style="display:flex;gap:10px;flex-shrink:0">' +
          '<button id="fm-consent-decline" type="button" style="cursor:pointer;border:1px solid #6b7280;background:transparent;color:#f9fafb;padding:9px 16px;border-radius:8px;font:inherit;font-weight:600">Decline</button>' +
          '<button id="fm-consent-accept" type="button" style="cursor:pointer;border:0;background:#2563eb;color:#fff;padding:9px 18px;border-radius:8px;font:inherit;font-weight:600">Accept</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(bar);
    document.getElementById('fm-consent-accept').onclick = function () { setConsent('granted'); loadAll(); bar.remove(); };
    document.getElementById('fm-consent-decline').onclick = function () {
      // Scripts loaded earlier this session can't be fully unloaded, so if
      // the visitor is revoking a prior acceptance, reload to apply it.
      var wasLoaded = !!(window.fbq || window.__fmGa4Loaded);
      setConsent('denied');
      bar.remove();
      if (wasLoaded) location.reload();
    };
  }

  // Persistent re-open hook for the footer "Cookie settings" link. Defined
  // regardless of the stored choice so visitors can always revisit it.
  window.fmOpenConsent = showBanner;

  var choice = getConsent();
  if (choice === 'granted') {
    loadAll();
  } else if (choice !== 'denied') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', showBanner);
    } else {
      showBanner();
    }
  }
})();
</script>
<!-- End consent-gated analytics -->
`;
}

function escapeHtmlAttr(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Build invoice-specific social meta so a shared /i/<id> link does not
// show the big landing-page hero image. Falls back to neutral copy if
// the invoice can't be resolved.
async function invoiceMetaForPath(pathname) {
  const m = pathname.match(/^\/i\/([0-9a-f-]{36})$/i);
  if (!m) return null;
  try {
    const { rows } = await query(
      `SELECT i.invoice_number,
              o.name AS organization_name,
              s.company_name
       FROM invoices i
       JOIN organizations o ON o.id = i.organization_id
       LEFT JOIN organization_settings s ON s.organization_id = i.organization_id
       WHERE i.id = $1
         AND i.deleted_at IS NULL
         AND i.status IN ('sent', 'paid')
       LIMIT 1`,
      [m[1]]
    );
    if (rows.length === 0) {
      return { title: 'Invoice — Field Manager', description: 'View and pay your invoice.' };
    }
    const r = rows[0];
    const company = r.company_name || r.organization_name || 'Field Manager';
    return {
      title: `Invoice #${r.invoice_number} from ${company}`,
      description: 'Tap to view and pay your invoice.',
    };
  } catch (err) {
    return { title: 'Invoice — Field Manager', description: 'View and pay your invoice.' };
  }
}

// Same idea for /q/<id> — the public quote page. Avoids the landing-page
// hero leaking into Messages/WhatsApp previews when a quote link is shared.
async function quoteMetaForPath(pathname) {
  const m = pathname.match(/^\/q\/([0-9a-f-]{36})$/i);
  if (!m) return null;
  try {
    const { rows } = await query(
      `SELECT o.name AS organization_name, s.company_name
       FROM quotes q
       JOIN organizations o ON o.id = q.organization_id
       LEFT JOIN organization_settings s ON s.organization_id = q.organization_id
       WHERE q.id = $1
         AND q.deleted_at IS NULL
         AND q.status IN ('sent', 'accepted', 'declined')
       LIMIT 1`,
      [m[1]]
    );
    if (rows.length === 0) {
      return { title: 'Quote — Field Manager', description: 'View and respond to your quote.' };
    }
    const r = rows[0];
    const company = r.company_name || r.organization_name || 'Field Manager';
    return {
      title: `Quote from ${company}`,
      description: 'Tap to view the estimate and accept or decline.',
    };
  } catch (err) {
    return { title: 'Quote — Field Manager', description: 'View and respond to your quote.' };
  }
}

// Same idea for /book/<slug> — the public booking form. We surface the
// company name so a shared link reads like "Book a service with Acme
// Lawn Care" instead of the generic landing-page social preview.
async function bookingMetaForPath(pathname) {
  const m = pathname.match(/^\/book\/([a-z0-9-]{1,60})$/i);
  if (!m) return null;
  try {
    const { rows } = await query(
      `SELECT o.name AS organization_name, s.company_name
       FROM organizations o
       LEFT JOIN organization_settings s ON s.organization_id = o.id
       WHERE o.slug = $1 AND o.deleted_at IS NULL
       LIMIT 1`,
      [m[1].toLowerCase()]
    );
    if (rows.length === 0) {
      return { title: 'Request a booking — Field Manager', description: 'Fill out a short form and we will get back to you.' };
    }
    const r = rows[0];
    const company = r.company_name || r.organization_name || 'Field Manager';
    return {
      title: `Book a service with ${company}`,
      description: `Fill out a short form and ${company} will get back to you to confirm.`,
    };
  } catch (err) {
    return { title: 'Request a booking — Field Manager', description: 'Fill out a short form and we will get back to you.' };
  }
}

// /r/<token> — a customer's private referral page. Same treatment as an
// invoice link: the business's name, no image, and nothing about the
// customer — the preview is what a chat app shows to anyone in the thread.
async function referralPageMetaForPath(pathname) {
  const m = pathname.match(/^\/r\/([A-Za-z0-9_-]{20,64})$/);
  if (!m) return null;
  const fallback = { title: 'Your referrals', description: 'Your referral link and the credit it has earned you.' };
  try {
    const { rows } = await query(
      `SELECT o.name AS organization_name, s.company_name
       FROM customers c
       JOIN organizations o ON o.id = c.organization_id AND o.deleted_at IS NULL
       LEFT JOIN organization_settings s ON s.organization_id = o.id
       WHERE c.referral_page_token = $1 AND c.deleted_at IS NULL LIMIT 1`,
      [m[1]]
    );
    if (rows.length === 0) return fallback;
    const company = rows[0].company_name || rows[0].organization_name;
    return {
      title: `Your referrals — ${company}`,
      description: `Your referral link for ${company}, and the credit it has earned you.`,
    };
  } catch (err) { return fallback; }
}

// /<slug> — the hosted per-tenant landing page. Unlike invoices/quotes, here
// we WANT a rich preview: inject the tenant's hero (or first gallery) image so
// a shared landing-page link shows their photo instead of the Field Manager
// logo. Returns null for reserved paths, unknown slugs, or unpublished pages,
// so those fall through to the default meta.
async function landingMetaForPath(pathname) {
  const m = pathname.match(/^\/([a-z0-9][a-z0-9-]{1,30}[a-z0-9])$/i);
  if (!m) return null;
  const slug = m[1].toLowerCase();
  if (RESERVED_SLUGS.has(slug)) return null;
  try {
    const { rows } = await query(
      `SELECT o.name AS organization_name, s.company_name, s.tagline, s.landing_page_config
       FROM organizations o
       LEFT JOIN organization_settings s ON s.organization_id = o.id
       WHERE o.slug = $1 AND o.deleted_at IS NULL
       LIMIT 1`,
      [slug]
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    const cfg = r.landing_page_config || {};
    if (cfg.enabled !== true) return null; // unpublished — leave default meta
    const company = r.company_name || r.organization_name || 'Field Manager';
    const isHttp = (u) => typeof u === 'string' && /^https?:\/\//i.test(u);
    const gallery = Array.isArray(cfg.gallery) ? cfg.gallery : [];
    const firstGallery = gallery.find((g) => g && isHttp(g.url));
    const image = [cfg.hero_image_url, firstGallery && firstGallery.url, cfg.background_image_url]
      .find(isHttp) || null;
    const title = (typeof cfg.hero_title === 'string' && cfg.hero_title.trim())
      ? cfg.hero_title.trim()
      : company;
    const description = (typeof cfg.hero_subtitle === 'string' && cfg.hero_subtitle.trim())
      ? cfg.hero_subtitle.trim()
      : ((r.tagline && r.tagline.trim()) || (typeof cfg.tagline === 'string' && cfg.tagline.trim()) || `Visit ${company}.`);
    return { title, description, image };
  } catch (err) {
    return null;
  }
}

function applySocialMeta(html, meta) {
  if (!meta) return html;
  const t = escapeHtmlAttr(meta.title);
  const d = escapeHtmlAttr(meta.description);
  html = html
    // Title swap (browser tab + SEO)
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${t}</title>`)
    // OG + Twitter title/description swaps
    .replace(/<meta property="og:title" content="[^"]*"\s*\/?>/, `<meta property="og:title" content="${t}" />`)
    .replace(/<meta property="og:description" content="[^"]*"\s*\/?>/, `<meta property="og:description" content="${d}" />`)
    .replace(/<meta name="twitter:title" content="[^"]*"\s*\/?>/, `<meta name="twitter:title" content="${t}" />`)
    .replace(/<meta name="twitter:description" content="[^"]*"\s*\/?>/, `<meta name="twitter:description" content="${d}" />`);

  if (meta.image) {
    // Rich preview: point og/twitter image at the tenant's photo and keep the
    // large-image Twitter card. Drop the hard-coded 1200x630 dimensions since
    // the tenant image has its own aspect ratio.
    const img = escapeHtmlAttr(meta.image);
    return html
      .replace(/<meta property="og:image" content="[^"]*"\s*\/?>/, `<meta property="og:image" content="${img}" />`)
      .replace(/<meta property="og:image:width" content="[^"]*"\s*\/?>/, '')
      .replace(/<meta property="og:image:height" content="[^"]*"\s*\/?>/, '')
      .replace(/<meta name="twitter:image" content="[^"]*"\s*\/?>/, `<meta name="twitter:image" content="${img}" />`);
  }

  // No image (invoices/quotes/booking): strip the big hero image so previews
  // fall back to text + favicon, and drop the Twitter card to a small summary.
  return html
    .replace(/<meta property="og:image[^"]*" content="[^"]*"\s*\/?>/g, '')
    .replace(/<meta name="twitter:card" content="[^"]*"\s*\/?>/, '<meta name="twitter:card" content="summary" />')
    .replace(/<meta name="twitter:image" content="[^"]*"\s*\/?>/, '');
}

async function serveIndex(req, res) {
  let pixelId = null;
  let ga4Id = null;
  try {
    const settings = await getSystemSettings();
    pixelId = settings.meta_pixel_id || null;
    ga4Id = settings.ga4_measurement_id || null;
  } catch (err) { /* defaults already null */ }
  let html = RAW_INDEX_HTML.replace('%TRACKING_SCRIPTS%', consentAndTrackingScript(pixelId, ga4Id));
  const social = (await invoiceMetaForPath(req.path))
    || (await quoteMetaForPath(req.path))
    || (await bookingMetaForPath(req.path))
    || (await referralPageMetaForPath(req.path))
    || (await landingMetaForPath(req.path));
  if (social) html = applySocialMeta(html, social);
  // A private page has no business in a search index.
  if (/^\/r\//.test(req.path)) res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.set('Cache-Control', 'no-cache, must-revalidate');
  res.send(html);
}

app.use(express.static(PUBLIC_DIR, {
  index: false,
  // The client bundle's filename carries a content hash, so a given URL's
  // bytes never change — cache it hard. index.html is served no-cache, so a
  // rebuild's new filename is picked up on the very next page load.
  setHeaders: (res, filePath) => {
    if (/[\\/]app\.[0-9a-f]{12}\.js$/.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  },
}));

// Injects the booking form into a client's own site and keeps the iframe as
// tall as its contents, so the form never sits in a scrollbox. Height arrives
// by postMessage from the booking page; we accept it only from our own origin.
const EMBED_JS = `(function () {
  var s = document.currentScript;
  if (!s) return;
  var slug = s.getAttribute('data-org');
  if (!slug) return;
  var origin = new URL(s.src, location.href).origin;
  var host = s.parentNode;

  // ---- look like the page we are on ----
  // Read the host's font, text colour, background and button style, and hand
  // them to the form. Any of it can be set by hand on the script tag instead:
  //   data-accent="#0a7d5a" data-accent-text="#ffffff" data-text="#222222"
  //   data-background="#ffffff" data-font="Georgia, serif" data-radius="6"
  // and data-match="off" keeps Field Manager's own look.
  var cv = document.createElement('canvas'); cv.width = cv.height = 1;
  var cx = cv.getContext && cv.getContext('2d', { willReadFrequently: true });
  // Any CSS colour -> [r, g, b, a]. Painted and read back, so named colours,
  // hsl(), oklch() and the rest all come out the same way.
  function rgba(c) {
    if (!cx || !c) return null;
    try {
      cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1);
      var d = cx.getImageData(0, 0, 1, 1).data;
      if (d[3] === 0) return [0, 0, 0, 0];
      // Read back premultiplied: undo it so a translucent colour keeps its hue.
      return [d[0], d[1], d[2], d[3] / 255];
    } catch (e) { return null; }
  }
  function hex(c) { return '#' + [c[0], c[1], c[2]].map(function (n) { return ('0' + Math.round(n).toString(16)).slice(-2); }).join(''); }
  function far(a, b) { return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) > 90; }
  function lum(c) { return (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255; }
  function attr(n) { var v = s.getAttribute(n); return v && v.trim() ? v.trim() : null; }
  function colorAttr(n) { var v = attr(n); var c = v ? rgba(v) : null; return c && c[3] > 0 ? c : null; }

  var q = ['embed=1'];
  var ref = new URLSearchParams(location.search).get('ref');
  if (ref) q.push('ref=' + encodeURIComponent(ref.slice(0, 16)));

  if (attr('data-match') !== 'off') {
    try {
      var cs = getComputedStyle(host);
      var text = colorAttr('data-text') || rgba(cs.color);
      // The first ancestor that actually paints a background.
      var bg = colorAttr('data-background');
      for (var n = host; !bg && n && n.nodeType === 1; n = n.parentNode) {
        var b = rgba(getComputedStyle(n).backgroundColor);
        if (b && b[3] > 0.5) bg = b;
      }
      if (!bg) bg = [255, 255, 255, 1];
      if (!text || !far(text, bg)) text = lum(bg) > 0.5 ? [25, 23, 15, 1] : [240, 240, 240, 1];

      // The accent is whatever this site paints its buttons with.
      var accent = colorAttr('data-accent'), accentText = colorAttr('data-accent-text'), radius = attr('data-radius');
      if (!accent) {
        var els = document.querySelectorAll('button, input[type="submit"], [role="button"], a[class*="btn"], a[class*="button"], [class*="btn"], [class*="button"]');
        for (var i = 0; i < els.length && i < 80 && !accent; i++) {
          var el = els[i], r = el.getBoundingClientRect();
          if (r.width < 48 || r.height < 20 || r.height > 90) continue;
          var st = getComputedStyle(el), eb = rgba(st.backgroundColor);
          if (!eb || eb[3] < 0.6 || !far(eb, bg)) continue;
          accent = eb;
          if (!accentText) accentText = rgba(st.color);
          if (radius == null) radius = parseFloat(st.borderTopLeftRadius);
        }
      }
      // No button to copy: a link's colour, and failing that the text colour.
      if (!accent) {
        var a = document.querySelector('main a, article a, p a, a');
        var ac = a && rgba(getComputedStyle(a).color);
        accent = ac && ac[3] > 0.5 && far(ac, bg) ? ac : text;
      }
      if (!accentText || !far(accentText, accent)) accentText = lum(accent) > 0.6 ? [20, 20, 20, 1] : [255, 255, 255, 1];

      q.push('text=' + encodeURIComponent(hex(text)), 'bg=' + encodeURIComponent(hex(bg)),
        'accent=' + encodeURIComponent(hex(accent)), 'accentText=' + encodeURIComponent(hex(accentText)));
      if (radius != null && isFinite(parseFloat(radius))) q.push('radius=' + Math.min(28, Math.max(0, parseFloat(radius))));
      var font = attr('data-font') || cs.fontFamily;
      if (font) q.push('font=' + encodeURIComponent(font.slice(0, 300)));
      var size = parseFloat(cs.fontSize);
      if (isFinite(size)) q.push('size=' + Math.min(18, Math.max(14, size)));
    } catch (e) { /* the form still works in its own colours */ }
  }

  var f = document.createElement('iframe');
  f.src = origin + '/book/' + encodeURIComponent(slug) + '?' + q.join('&');
  f.title = 'Booking request form';
  f.loading = 'lazy';
  f.setAttribute('allowtransparency', 'true');
  f.style.cssText = 'width:100%;border:0;display:block;min-height:480px;background:transparent;color-scheme:normal;';
  f.setAttribute('scrolling', 'no');
  host.insertBefore(f, s);

  window.addEventListener('message', function (e) {
    if (e.origin !== origin) return;
    var d = e.data;
    if (!d || d.type !== 'fieldmgr:height') return;
    if (e.source !== f.contentWindow) return;
    var h = parseInt(d.height, 10);
    if (h > 0 && h < 5000) f.style.height = h + 'px';
  });
})();`;

// Prebuilt content pages (scripts/build-pages.js): real static HTML for
// /learn/* and niche landing pages, served ahead of the SPA catch-all so
// crawlers index proper documents instead of a client-rendered shell.
// Missing manifest (build not run) just means these routes fall through.
let prebuiltPages = {};
try {
  prebuiltPages = JSON.parse(
    fs.readFileSync(path.join(PUBLIC_DIR, '_pages', 'manifest.json'), 'utf8')
  );
} catch (err) { /* no content build — SPA handles everything */ }

// Content pages get the same consent-gated tracking injection as the SPA, so
// the cookie banner and analytics behave identically wherever a visitor lands.
async function servePrebuilt(req, res, file) {
  let pixelId = null;
  let ga4Id = null;
  try {
    const settings = await getSystemSettings();
    pixelId = settings.meta_pixel_id || null;
    ga4Id = settings.ga4_measurement_id || null;
  } catch (err) { /* defaults already null */ }

  let html = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8')
    .replace('%TRACKING_SCRIPTS%', consentAndTrackingScript(pixelId, ga4Id));

  // Prices are tokens in the prebuilt HTML so a running sale is reflected
  // without a rebuild. If pricing can't be read, fall back to the listed
  // price rather than shipping raw {{price}} to a visitor.
  try {
    html = applyPricingTokens(html, await getPublicPricing());
  } catch (err) {
    html = applyPricingTokens(html, { active: false, listed: 29, price: 29 });
  }

  res.set('Content-Type', 'text/html; charset=utf-8');
  res.set('Cache-Control', 'no-cache, must-revalidate');
  res.send(html);
}

// /book/<slug> — the public request form, served as its own lightweight
// document ahead of the SPA catch-all. It used to fall through and load the
// whole application to draw a contact form, which is slow for a conversion
// page and far too heavy to embed in someone else's site.
//
// This is the ONLY route that may be framed cross-origin. Helmet sets
// X-Frame-Options: SAMEORIGIN globally, which is what must stay true for the
// authenticated app — a framable app is a clickjacking target. A public
// lead-capture form with no session and no destructive action is not, so the
// header is cleared here and only here.
app.get('/book/:slug', async (req, res, next) => {
  const slug = (req.params.slug || '').toLowerCase();
  if (!bookingPage.SLUG_RE.test(slug)) return next();
  try {
    res.removeHeader('X-Frame-Options');
    res.setHeader('Content-Security-Policy', 'frame-ancestors *');
    // Helmet also sets Cross-Origin-Resource-Policy: same-origin globally,
    // which blocks another site from loading this at all. Both headers have
    // to be relaxed together or the frame stays empty.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    const org = await bookingPage.loadOrg(slug);
    if (!org) return res.status(404).type('html').send(bookingPage.notFoundPage());
    // A referral link: /book/<slug>?ref=<code>. An unknown code, or the
    // Referrals section being off, just renders the ordinary page.
    let referrer = null;
    const ref = typeof req.query.ref === 'string' ? req.query.ref.trim().slice(0, 16) : '';
    if (ref) {
      const r = await resolveReferrer({ query }, org.id, { code: ref });
      if (r) referrer = { code: ref.toUpperCase(), name: r.first_name || r.business_name || 'A friend' };
    }
    // Embedded: the form alone, dressed in whatever the host page passed.
    const embed = req.query.embed === '1';
    res.type('html').send(bookingPage.renderPage({
      slug, org, referrer, appUrl: process.env.APP_URL || 'https://fieldmgr.com',
      embed, theme: embed ? bookingPage.sanitizeTheme(req.query) : null,
    }));
  } catch (err) { next(err); }
});

// One-line embed: <script src="/embed.js" data-org="slug"></script>. Kept as a
// route rather than a static file so it can be served with a long cache and
// without a build step.
app.get('/embed.js', (req, res) => {
  res.type('application/javascript');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  // The whole point of this file is to be loaded by someone else's site.
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.send(EMBED_JS);
});

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  const prebuilt = prebuiltPages[req.path.replace(/\/+$/, '') || '/'];
  if (prebuilt) return servePrebuilt(req, res, prebuilt).catch(next);
  serveIndex(req, res).catch(next);
});

app.use(errorHandler);

module.exports = app;
