// E-book sales through Stripe Checkout with Managed Payments: Stripe is the merchant of record and handles VAT on
// digital sales, fraud and disputes.
//   GET /api/buy/:slug               creates a Checkout Session for the book and sends the reader to Stripe
//   GET /thank-you/?session_id=…     confirms the payment and shows the download button
//   GET /api/download?session_id=…   sends the ePub (for 30 days after purchase)
// A book is sold here when its JSON has "stripe": true, "status": "available", a price and "epub_file".
// The file lives in private/books/ (included in this function by netlify.toml, never published with the site).
// Env (set by the owner in Netlify, never in code): STRIPE_SECRET_KEY of the Knightlight Books Stripe account.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TAX_CODE = 'txcd_10302000'; // Digital Books - downloaded - non subscription - with permanent rights
const DAYS = 30;
const SITE = () => (process.env.URL || 'https://knightlightbooks.co.uk').replace(/\/$/, '');
const EMAIL = 'knightlightbooks@gmail.com';
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOTS = [...new Set([process.cwd(), path.resolve(here, '..', '..'), path.resolve(here, '..'), here, '/var/task'])];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const BOT = /bot|crawl|spider|slurp|preview|headless|facebookexternalhit|embedly|curl|wget|python/i;

async function locate(rel) { for (const r of ROOTS) { const p = path.join(r, rel); try { if ((await stat(p)).isFile()) return p; } catch {} } return null; }
async function book(slug) {
  if (!/^[a-z0-9-]{1,80}$/.test(slug || '')) return null;
  const p = await locate(`content/books/${slug}.json`); if (!p) return null;
  try { return JSON.parse(await readFile(p, 'utf8')); } catch { return null; }
}
const sellable = b => b && b.stripe === true && b.status === 'available' && +b.price > 0 && /^[\w.-]+\.epub$/i.test(b.epub_file || '');

async function stripe(method, p, body) {
  const key = (process.env.STRIPE_SECRET_KEY || '').trim(); if (!key) throw Object.assign(new Error('Payments are not set up yet'), { setup: true });
  const r = await fetch('https://api.stripe.com/v1/' + p, { method, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body ? new URLSearchParams(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(d.error?.message || 'Stripe ' + r.status); e.status = r.status; e.param = d.error?.param || ''; throw e; }
  return d;
}
const sessionOk = id => /^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(id || '');
async function paidSession(id) {
  if (!sessionOk(id)) return null;
  const s = await stripe('GET', 'checkout/sessions/' + id).catch(() => null);
  if (!s || s.payment_status !== 'paid' || !s.metadata?.book) return null;
  return { s, expired: Date.now() / 1000 - s.created > DAYS * 86400 };
}

// pages use the site's own frame (header, footer, styles) from /thanks/, with our content in <main>
async function page(title, inner, status = 200) {
  let html = '';
  try { const r = await fetch(SITE() + '/thanks/'); if (r.ok) html = await r.text(); } catch {}
  const main = `<main id="main"><section class="wrap narrow sec center">${inner}</section></main>`;
  if (/<main[\s>][\s\S]*<\/main>/.test(html)) html = html.replace(/<main[\s>][\s\S]*<\/main>/, main).replace(/<title>[\s\S]*?<\/title>/, `<title>${esc(title)} · Knightlight Books</title>`);
  else html = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · Knightlight Books</title><link rel="stylesheet" href="/assets/site.css"></head><body>${main}</body></html>`;
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex' } });
}
const back = (b, msg) => page('Checkout', `<h1>Sorry</h1><p class="lead">${esc(msg)}</p><p><a class="btn" href="${b ? `/books/${esc(b.slug)}/` : '/books/'}">Back to the book</a></p><p class="small muted">Or email <a href="mailto:${EMAIL}">${EMAIL}</a> and we'll help.</p>`, 503);

async function buy(req, slug) {
  const b = await book(slug);
  if (!sellable(b)) return Response.redirect(SITE() + (b ? `/books/${b.slug}/` : '/books/'), 302);
  if (BOT.test(req.headers.get('user-agent') || '')) return Response.redirect(`${SITE()}/books/${b.slug}/`, 302);
  if (!await locate('private/books/' + b.epub_file)) { console.error('missing file', b.epub_file); return back(b, 'This book is not available to buy here just now.'); }
  const body = {
    mode: 'payment', 'managed_payments[enabled]': 'true',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'gbp',
    'line_items[0][price_data][unit_amount]': String(Math.round(+b.price * 100)),
    'line_items[0][price_data][tax_behavior]': 'inclusive',
    'line_items[0][price_data][product_data][name]': `${b.title} (${b.format || 'ePub'})`,
    'line_items[0][price_data][product_data][description]': `By ${b.author || 'Knightlight Books'}. E-book, instant download.`,
    'line_items[0][price_data][product_data][tax_code]': TAX_CODE,
    'line_items[0][price_data][product_data][metadata][book]': b.slug,
    'metadata[book]': b.slug,
    success_url: SITE() + '/thank-you/?session_id={CHECKOUT_SESSION_ID}',
    cancel_url: `${SITE()}/books/${b.slug}/`,
    'custom_text[submit][message]': 'Your ePub is ready to download as soon as payment goes through. Once you download it, the 14-day cancellation period ends. Faulty files are always replaced or refunded.',
  };
  if (b.cover_front) body['line_items[0][price_data][product_data][images][0]'] = SITE() + b.cover_front;
  try {
    let s;
    try { s = await stripe('POST', 'checkout/sessions', body); }
    catch (e) { // if Managed Payments rejects an optional field, try once without the optional extras
      if (e.status !== 400 || !/custom_text|tax_behavior|images/.test(e.param + e.message)) throw e;
      delete body['custom_text[submit][message]']; delete body['line_items[0][price_data][tax_behavior]']; delete body['line_items[0][price_data][product_data][images][0]'];
      s = await stripe('POST', 'checkout/sessions', body);
    }
    return Response.redirect(s.url, 303);
  } catch (e) {
    console.error('checkout', e.message);
    return back(b, e.setup ? 'Card payments are being set up. Please try again shortly.' : 'We couldn\'t start the checkout. Please try again in a minute.');
  }
}

async function thanks(url) {
  const id = url.searchParams.get('session_id');
  const ok = await paidSession(id).catch(() => null);
  if (!ok) return page('Thank you', `<h1>Thank you</h1><p class="lead">We're still confirming your payment. Refresh this page in a minute.</p><p class="small muted">If it doesn't appear, email <a href="mailto:${EMAIL}">${EMAIL}</a> with the email address you paid with and we'll send your book.</p>`, 200);
  const b = await book(ok.s.metadata.book);
  const name = b?.title || 'your book';
  if (ok.expired) return page('Download expired', `<h1>This download link has expired</h1><p class="lead">Download links last ${DAYS} days. Email <a href="mailto:${EMAIL}">${EMAIL}</a> and we'll send ${esc(name)} again.</p>`, 410);
  return page('Thank you', `<p class="eyebrow">Order confirmed</p><h1>Thank you!</h1><p class="lead">${esc(name)} is yours. Your receipt is on its way by email.</p>
<p><a class="btn btn-lg" href="/api/download?session_id=${encodeURIComponent(id)}" download>Download the ePub</a></p>
<p class="small muted">Bookmark this page: the download works for ${DAYS} days. The ePub reads on Kobo, Apple Books, Google Play Books and most e-readers. For Kindle, send it with Amazon's <a href="https://www.amazon.co.uk/sendtokindle" rel="noopener">Send to Kindle</a>.</p>
<p class="small muted">Any problem with the file? Email <a href="mailto:${EMAIL}">${EMAIL}</a> and we'll put it right.</p>`);
}

async function download(url) {
  const ok = await paidSession(url.searchParams.get('session_id')).catch(() => null);
  if (!ok) return new Response('Download not found. Please use the link on your thank-you page.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (ok.expired) return new Response(`This download link has expired. Email ${EMAIL} and we'll send your book again.`, { status: 410, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  const b = await book(ok.s.metadata.book); const p = b && await locate('private/books/' + b.epub_file);
  if (!p) { console.error('missing file for', ok.s.metadata.book); return new Response(`Sorry, the file isn't available right now. Email ${EMAIL} and we'll send it.`, { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } }); }
  const name = (b.title || b.slug).replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') + '.epub';
  return new Response(await readFile(p), { headers: { 'content-type': 'application/epub+zip', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex' } });
}

// owner check without secrets: which books are on sale here and whether their files are found
async function check() {
  const { readdir } = await import('node:fs/promises');
  const dir = await (async () => { for (const r of ROOTS) { const d = path.join(r, 'content/books'); try { await stat(d); return d; } catch {} } return null; })();
  const out = { key: !!(process.env.STRIPE_SECRET_KEY || '').trim(), books: {} };
  if (dir) for (const f of (await readdir(dir)).filter(f => f.endsWith('.json'))) { const b = await book(f.slice(0, -5)); if (b?.stripe) out.books[b.slug] = { sellable: sellable(b), file: !!(b.epub_file && await locate('private/books/' + b.epub_file)), price: b.price }; }
  return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

export default async req => {
  const url = new URL(req.url);
  if (url.pathname.startsWith('/api/buy/')) return buy(req, decodeURIComponent(url.pathname.slice('/api/buy/'.length)).replace(/\/$/, ''));
  if (url.pathname === '/api/download') return download(url);
  if (url.pathname === '/api/shop-check') return check();
  return thanks(url);
};
export const config = { path: ['/api/buy/*', '/thank-you/', '/thank-you', '/api/download', '/api/shop-check'] };
