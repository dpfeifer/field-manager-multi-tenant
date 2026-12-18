const { invoiceBalance } = require('./credits');
const { groupInvoiceLines, lineLabel } = require('../../public/shared/lines');

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function appUrl(orgSlug) {
  const base = process.env.APP_URL || 'https://fieldmgr.com';
  return orgSlug ? `${base}` : base;
}

function moneyUSD(n) {
  const v = parseFloat(n);
  if (!isFinite(v)) return '$0.00';
  return '$' + v.toFixed(2);
}

function shellHTML({ heading, bodyHtml, footerHtml }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(heading)}</title>
</head>
<body style="margin:0; padding:0; background:#faf8f4; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; color:#2d2a26;">
  <div style="max-width:600px; margin:40px auto; background:#ffffff; border-radius:12px; padding:40px; box-shadow:0 4px 14px rgba(45,42,38,0.06);">
    <h1 style="margin:0 0 8px; font-size:20px; letter-spacing:-0.01em;">${escapeHtml(heading)}</h1>
    ${bodyHtml}
  </div>
  <div style="max-width:600px; margin:24px auto; text-align:center; color:#6d6a64; font-size:12px;">
    ${footerHtml || ''}
  </div>
</body>
</html>`;
}

// A visit's day, short: "Fri, Dec 18".
function visitDay(ymd) {
  const d = new Date(`${ymd}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(ymd || '');
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// The rows of an invoice's table (item, quantity, amount). Each line says its
// service, with what was done under it; a visit of several lines sits under
// the job's name and the day, as on the invoice itself.
function lineRowsHtml(lines) {
  const cell = 'padding:8px 0; border-bottom:1px solid #ece6d8;';
  const quiet = 'display:block; margin-top:2px; font-size:13px; color:#6d6a64;';
  return groupInvoiceLines(lines).map((g) => {
    const heading = g.apart ? `
    <tr><td colspan="3" style="height:12px; font-size:0; line-height:0;">&nbsp;</td></tr>` : g.headed
      ? `
    <tr>
      <td colspan="3" style="padding:14px 0 2px; font-size:11px; font-weight:600; text-transform:uppercase; letter-spacing:0.06em; color:#6d6a64;">${escapeHtml(g.title)} · ${escapeHtml(visitDay(g.date))}</td>
    </tr>` : '';
    const rows = g.lines.map((li) => {
      const label = lineLabel(li);
      const under = g.plain ? [visitDay(g.date), label.sub].filter(Boolean).join(' · ') : label.sub;
      const main = li.service ? `<strong style="font-weight:600;">${escapeHtml(label.main)}</strong>` : escapeHtml(label.main);
      return `
    <tr>
      <td style="${cell}">${main}${under ? `<span style="${quiet}">${escapeHtml(under)}</span>` : ''}</td>
      <td style="${cell} text-align:right; vertical-align:top;">${li.quantity || 0}</td>
      <td style="${cell} text-align:right; vertical-align:top;">${moneyUSD(li.amount)}</td>
    </tr>`;
    }).join('');
    return heading + rows;
  }).join('');
}

function invoiceTemplate({ invoice, org, settings, total, subtotal, discount, tax, referral = null }) {
  const companyName = settings.company_name || org.name;
  const customerLabel = settings.customer_label || 'Customer';
  const customerName = (invoice.customer_business_name) ||
    [invoice.customer_first_name, invoice.customer_last_name].filter(Boolean).join(' ') ||
    customerLabel;
  const invoiceUrl = `${process.env.APP_URL || 'https://fieldmgr.com'}/i/${invoice.id}`;
  // Part of it already covered, by credit or by card: the email then says what
  // is left to pay, as the invoice's own page does.
  const credit = Math.max(0, parseFloat(invoice.credit_applied) || 0);
  const byCard = Math.max(0, parseFloat(invoice.amount_paid) || 0);
  const partly = invoice.status !== 'paid' && (credit > 0 || byCard > 0);
  const balance = partly ? invoiceBalance(invoice) : total;
  const owing = invoice.status !== 'paid' && balance > 0;
  const amount = partly ? `${moneyUSD(balance)} due` : moneyUSD(total);
  const small = (words) => `<p style="margin:8px 0; color:#6d6a64; text-align:right; font-size:14px;">${words}</p>`;
  const venmo = settings.venmo_handle && owing
    ? `<p style="margin:16px 0 0;"><strong>Pay via Venmo:</strong> @${escapeHtml(settings.venmo_handle)}</p>`
    : '';
  const lineItemsHtml = lineRowsHtml(invoice.line_items);

  const bodyHtml = `
    <p style="margin:0 0 8px; color:#6d6a64; font-size:14px;">Invoice from ${escapeHtml(companyName)}</p>
    <p style="margin:0 0 24px; color:#6d6a64; font-size:14px;">Hi ${escapeHtml(customerName)}, here's your invoice. The full version is available at the link below — you can also save or print it.</p>

    <table style="width:100%; border-collapse:collapse; margin:16px 0;">
      <thead><tr>
        <th style="text-align:left; font-size:11px; text-transform:uppercase; color:#6d6a64; letter-spacing:0.06em; padding-bottom:6px;">Item</th>
        <th style="text-align:right; font-size:11px; text-transform:uppercase; color:#6d6a64; letter-spacing:0.06em; padding-bottom:6px;">Qty</th>
        <th style="text-align:right; font-size:11px; text-transform:uppercase; color:#6d6a64; letter-spacing:0.06em; padding-bottom:6px;">Amount</th>
      </tr></thead>
      <tbody>${lineItemsHtml}</tbody>
    </table>

    ${discount > 0 ? `<p style="margin:8px 0; color:#6d6a64; text-align:right; font-size:14px;">Discount: −${moneyUSD(discount)}</p>` : ''}
    ${tax > 0 ? `<p style="margin:8px 0; color:#6d6a64; text-align:right; font-size:14px;">Tax: ${moneyUSD(tax)}</p>` : ''}
    ${partly ? small(`Total: ${moneyUSD(total)}`) : ''}
    ${partly && credit > 0 ? small(`Credit applied: −${moneyUSD(credit)}`) : ''}
    ${partly && byCard > 0 ? small(`Paid by card: −${moneyUSD(byCard)}`) : ''}
    <p style="margin:16px 0; text-align:right; font-size:18px; font-weight:600;">${partly ? 'Balance due' : 'Total'}: ${moneyUSD(balance)}</p>

    ${invoice.description ? `<p style="margin:24px 0 8px; color:#2d2a26;">${escapeHtml(invoice.description)}</p>` : ''}

    <div style="margin-top:24px;">
      <a href="${invoiceUrl}" style="display:inline-block; background:#4a5e7a; color:#ffffff; text-decoration:none; padding:11px 18px; border-radius:8px; font-weight:600; font-size:14px;">View full invoice</a>
    </div>

    ${venmo}
    ${referral ? `<p style="margin:28px 0 0; padding-top:16px; border-top:1px solid #ece6d8; color:#6d6a64; font-size:13px; line-height:1.5;">Know someone who could use us? Share your link and earn ${referral.percent}% of ${referral.cap_jobs != null ? `their first ${referral.cap_jobs} jobs` : 'every job we do for them'} as credit:<br/><a href="${referral.link}" style="color:#2c3e57; word-break:break-all;">${escapeHtml(referral.link)}</a></p>` : ''}
  `;

  const footerHtml = `
    ${escapeHtml(companyName)}${settings.address ? `<br/>${escapeHtml(settings.address)}` : ''}<br/>
    ${settings.phone ? escapeHtml(settings.phone) + ' · ' : ''}${settings.email ? escapeHtml(settings.email) : ''}
  `;

  const html = shellHTML({
    heading: `Invoice #${invoice.invoice_number} — ${amount}`,
    bodyHtml,
    footerHtml,
  });

  const text = `${companyName}\n\nInvoice #${invoice.invoice_number}\nTotal: ${moneyUSD(total)}\n${partly && credit > 0 ? `Credit applied: -${moneyUSD(credit)}\n` : ''}${partly && byCard > 0 ? `Paid by card: -${moneyUSD(byCard)}\n` : ''}${partly ? `Balance due: ${moneyUSD(balance)}\n` : ''}\nView the full invoice: ${invoiceUrl}\n${settings.venmo_handle && owing ? `\nPay via Venmo: @${settings.venmo_handle}\n` : ''}${referral ? `\nKnow someone who could use us? Share your link and earn ${referral.percent}% as credit: ${referral.link}\n` : ''}`;

  return {
    subject: `Invoice #${invoice.invoice_number} from ${companyName} — ${amount}`,
    html,
    text,
  };
}

function quoteTemplate({ quote, org, settings, total, recipientName }) {
  const companyName = settings.company_name || org.name;
  const quoteUrl = `${process.env.APP_URL || 'https://fieldmgr.com'}/q/${quote.id}`;
  const bodyHtml = `
    <p style="margin:0 0 8px; color:#6d6a64; font-size:14px;">Estimate from ${escapeHtml(companyName)}</p>
    <p style="margin:0 0 24px; color:#6d6a64; font-size:14px;">Hi ${escapeHtml(recipientName || 'there')}, here's the quote we discussed.</p>

    ${quote.description ? `<p style="margin:8px 0 16px;"><strong>${escapeHtml(quote.description)}</strong></p>` : ''}

    <table style="width:100%; border-collapse:collapse; margin:16px 0;">
      <thead><tr>
        <th style="text-align:left; font-size:11px; text-transform:uppercase; color:#6d6a64; letter-spacing:0.06em; padding-bottom:6px;">Item</th>
        <th style="text-align:right; font-size:11px; text-transform:uppercase; color:#6d6a64; letter-spacing:0.06em; padding-bottom:6px;">Qty</th>
        <th style="text-align:right; font-size:11px; text-transform:uppercase; color:#6d6a64; letter-spacing:0.06em; padding-bottom:6px;">Amount</th>
      </tr></thead>
      <tbody>${(quote.line_items || []).map(li => `
        <tr>
          <td style="padding:8px 0; border-bottom:1px solid #ece6d8;">${escapeHtml(li.description || '')}</td>
          <td style="padding:8px 0; border-bottom:1px solid #ece6d8; text-align:right;">${li.quantity || 0}</td>
          <td style="padding:8px 0; border-bottom:1px solid #ece6d8; text-align:right;">${moneyUSD(li.amount)}</td>
        </tr>`).join('')}
      </tbody>
    </table>

    <p style="margin:16px 0; text-align:right; font-size:18px; font-weight:600;">Estimated total: ${moneyUSD(total)}</p>

    ${quote.notes ? `<p style="margin:24px 0; color:#6d6a64; font-size:14px; white-space:pre-line;">${escapeHtml(quote.notes)}</p>` : ''}

    <div style="margin-top:24px;">
      <a href="${quoteUrl}" style="display:inline-block; background:#4a5e7a; color:#ffffff; text-decoration:none; padding:11px 18px; border-radius:8px; font-weight:600; font-size:14px;">View &amp; respond</a>
    </div>

    <p style="margin:24px 0 0; color:#6d6a64; font-size:14px;">Open the link above to accept or decline. You can also reply to this email with questions.</p>
  `;
  const footerHtml = `
    ${escapeHtml(companyName)}${settings.address ? `<br/>${escapeHtml(settings.address)}` : ''}<br/>
    ${settings.phone ? escapeHtml(settings.phone) + ' · ' : ''}${settings.email ? escapeHtml(settings.email) : ''}
  `;
  const html = shellHTML({ heading: `Quote from ${companyName} — ${moneyUSD(total)}`, bodyHtml, footerHtml });
  const text = `${companyName}\n\n${quote.description ? quote.description + '\n\n' : ''}Estimated total: ${moneyUSD(total)}\n\nView & respond: ${quoteUrl}\n`;
  return { subject: `Quote from ${companyName} — ${moneyUSD(total)}`, html, text };
}

function teamInviteTemplate({ inviteeName, inviterName, orgName, setupUrl, role }) {
  const greeting = inviteeName ? `Hi ${escapeHtml(inviteeName)},` : 'Hi there,';
  const inviter = inviterName ? escapeHtml(inviterName) : 'A teammate';
  const roleLabel = { admin: 'an admin', lead: 'a lead', employee: 'an employee' }[role] || 'a team member';
  const bodyHtml = `
    <p style="margin:0 0 12px; color:#6d6a64; font-size:14px;">${greeting}</p>
    <p style="margin:0 0 12px; color:#6d6a64; font-size:14px;">${inviter} added you to <strong>${escapeHtml(orgName)}</strong> on Field Manager as ${roleLabel}.</p>
    <p style="margin:0 0 24px; color:#6d6a64; font-size:14px;">Click below to set your password and sign in. The link expires in 7 days.</p>
    <a href="${setupUrl}" style="display:inline-block; background:#4a5e7a; color:#ffffff; text-decoration:none; padding:11px 18px; border-radius:8px; font-weight:600; font-size:14px;">Set your password</a>
    <p style="margin:24px 0 0; color:#6d6a64; font-size:12px;">If you weren't expecting this invite, you can safely ignore this email.</p>
  `;
  const heading = `You're invited to ${orgName}`;
  const html = shellHTML({ heading, bodyHtml });
  const text = `${inviter} added you to ${orgName} on Field Manager as ${roleLabel}. Set your password (link expires in 7 days):\n\n${setupUrl}`;
  return { subject: `You're invited to ${orgName} on Field Manager`, html, text };
}

function passwordResetTemplate({ user, orgSlug, resetUrl }) {
  const bodyHtml = `
    <p style="margin:0 0 12px; color:#6d6a64; font-size:14px;">Someone (hopefully you) requested a password reset for your Field Manager account.</p>
    <p style="margin:0 0 24px; color:#6d6a64; font-size:14px;">Click below to set a new password. The link expires in 1 hour.</p>
    <a href="${resetUrl}" style="display:inline-block; background:#4a5e7a; color:#ffffff; text-decoration:none; padding:11px 18px; border-radius:8px; font-weight:600; font-size:14px;">Reset your password</a>
    <p style="margin:24px 0 0; color:#6d6a64; font-size:12px;">If you didn't request this, you can safely ignore this email.</p>
  `;
  const html = shellHTML({ heading: 'Reset your Field Manager password', bodyHtml });
  const text = `Reset your Field Manager password by visiting this link (expires in 1 hour):\n\n${resetUrl}\n\nIf you didn't request this, you can safely ignore this email.`;
  return { subject: 'Reset your Field Manager password', html, text };
}

// Editable template renderer (uses templateStore + substitution).
// Wraps the customizable intro in the standard shell with a CTA button.
// To a customer, from the owner: here is your link, here is what it earns you.
function referralInviteTemplate({ companyName, companyEmail, companyPhone, recipientName, percent, linkUrl, pageUrl }) {
  const pct = parseFloat(percent);
  const bodyHtml = `
    <p style="margin:0 0 20px; color:#6d6a64; font-size:14px;">From ${escapeHtml(companyName)}</p>
    <p style="margin:0 0 16px;">Hi ${escapeHtml(recipientName || 'there')},</p>
    <p style="margin:0 0 16px;">Know someone who could use us? Send them your personal booking link. When they book through it, you earn <strong>${pct}%</strong> of each job we do for them, as credit on your own account.</p>
    <p style="margin:0 0 20px; padding:14px 16px; background:#f3efe6; border-radius:8px; word-break:break-all;"><a href="${linkUrl}" style="color:#2c3e57; font-weight:600;">${escapeHtml(linkUrl)}</a></p>
    <div style="margin:0 0 20px;"><a href="${pageUrl}" style="display:inline-block; background:#2c3e57; color:#ffffff; text-decoration:none; padding:11px 18px; border-radius:8px; font-weight:600; font-size:14px;">See your referrals</a></div>
    <p style="margin:0; color:#6d6a64; font-size:14px;">That page is private to you: it shows who has booked through your link and the credit you have earned. Questions? Just reply to this email.</p>
  `;
  const footerHtml = `${escapeHtml(companyName)}<br/>${companyPhone ? escapeHtml(companyPhone) + ' · ' : ''}${companyEmail ? escapeHtml(companyEmail) : ''}`;
  const subject = `Your referral link for ${companyName}`;
  const html = shellHTML({ heading: 'Your referral link', bodyHtml, footerHtml });
  const text = `Hi ${recipientName || 'there'},\n\nKnow someone who could use us? Send them your personal booking link. When they book through it, you earn ${pct}% of each job we do for them, as credit on your own account.\n\n${linkUrl}\n\nSee your referrals: ${pageUrl}\n\n${companyName}\n`;
  return { subject, html, text };
}

// To a customer whose referral just earned them credit.
function referralCreditTemplate({ companyName, companyEmail, companyPhone, recipientName, referredName, amount, balance, pageUrl }) {
  const who = referredName || 'someone you referred';
  const bodyHtml = `
    <p style="margin:0 0 20px; color:#6d6a64; font-size:14px;">From ${escapeHtml(companyName)}</p>
    <p style="margin:0 0 16px;">Hi ${escapeHtml(recipientName || 'there')},</p>
    <p style="margin:0 0 16px;">We just finished a job for ${escapeHtml(who)}, who you sent our way &mdash; so <strong>${moneyUSD(amount)}</strong> has been added to your account as credit. Thank you for the referral.</p>
    <p style="margin:0 0 16px; padding:14px 16px; background:#f3efe6; border-radius:8px;">Your credit balance: <strong>${moneyUSD(balance)}</strong></p>
    ${pageUrl ? `<div style="margin:0 0 20px;"><a href="${pageUrl}" style="display:inline-block; background:#2c3e57; color:#ffffff; text-decoration:none; padding:11px 18px; border-radius:8px; font-weight:600; font-size:14px;">See your referrals</a></div>` : ''}
    <p style="margin:0; color:#6d6a64; font-size:14px;">We&#39;ll take it off an upcoming invoice. Questions? Just reply to this email.</p>
  `;
  const footerHtml = `${escapeHtml(companyName)}<br/>${companyPhone ? escapeHtml(companyPhone) + ' · ' : ''}${companyEmail ? escapeHtml(companyEmail) : ''}`;
  const subject = `You earned ${moneyUSD(amount)} in credit with ${companyName}`;
  const html = shellHTML({ heading: `You earned ${moneyUSD(amount)} in credit`, bodyHtml, footerHtml });
  const text = `Hi ${recipientName || 'there'},\n\nWe just finished a job for ${who}, who you sent our way, so ${moneyUSD(amount)} has been added to your account as credit. Thank you for the referral.\n\nYour credit balance: ${moneyUSD(balance)}\nWe'll take it off an upcoming invoice.${pageUrl ? `\n\nSee your referrals: ${pageUrl}` : ''}\n\n${companyName}\n`;
  return { subject, html, text };
}

function renderEditableTemplate(template, vars, { ctaLabel, ctaUrl, heading }) {
  const subject = (require('./templateStore').substitute(template.subject, vars));
  const introHtml = require('./templateStore').substitute(template.intro_html, vars);
  const introText = require('./templateStore').substitute(template.intro_text, vars);
  const cta = ctaUrl
    ? `<div style="margin:24px 0 0;">
         <a href="${ctaUrl}" style="display:inline-block; background:#4a5e7a; color:#ffffff; text-decoration:none; padding:11px 18px; border-radius:8px; font-weight:600; font-size:14px;">${escapeHtml(ctaLabel || 'Continue')}</a>
       </div>`
    : '';
  const bodyHtml = `${introHtml}${cta}`;
  const html = shellHTML({ heading: heading || subject, bodyHtml });
  return { subject, html, text: introText };
}

module.exports = { referralInviteTemplate, referralCreditTemplate, invoiceTemplate, quoteTemplate, passwordResetTemplate, teamInviteTemplate, renderEditableTemplate };
