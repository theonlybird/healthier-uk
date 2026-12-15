/**
 * NETLIFY COPY, generated from functions/api/contact.js by
 * tools/sync-netlify-functions.js. Edit that file and re-run the script.
 *
 * POST /api/contact — the "Send us a message" form on contact.html.
 *
 * Emails the message to the Healthier UK inbox, with Reply-To set to the
 * sender, so answering it is just pressing Reply. Nothing is stored anywhere
 * else: the repository is public, and an enquiry is not something to keep.
 *
 * Environment variables (shared with /api/join):
 *   RESEND_API_KEY, MAIL_TO, MAIL_FROM
 * Optional:
 *   TURNSTILE_SECRET, SITE_URL
 */

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

const isEmail = (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) && s.length <= 254;

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function verifyTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return true; // not configured yet
  const body = new FormData();
  body.append('secret', env.TURNSTILE_SECRET);
  body.append('response', token || '');
  if (ip) body.append('remoteip', ip);
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST', body,
  });
  const d = await r.json();
  return d.success === true;
}

export default async function handler(request) {
  const env = process.env;
  try {
    if (!env.RESEND_API_KEY || !env.MAIL_TO || !env.MAIL_FROM) {
      return json({ error: 'the contact form is not set up yet' }, 503);
    }

    const form = await request.formData();
    const field = (n) => (form.get(n) || '').toString().trim();

    if (field('hp_extra')) return json({ ok: true }); // a bot

    const ok = await verifyTurnstile(
      env, field('cf-turnstile-response'), request.headers.get('x-nf-client-connection-ip')
    );
    if (!ok) return json({ error: 'spam check failed, please reload and try again' }, 400);

    const name = field('name').slice(0, 100);
    const email = field('email').slice(0, 254);
    const organisation = field('organisation').slice(0, 150);
    const message = field('message').slice(0, 5000);

    if (!name) return json({ error: 'please give your name' }, 400);
    if (!isEmail(email)) return json({ error: 'please give a valid email address' }, 400);
    if (!message) return json({ error: 'please write a message' }, 400);

    const siteUrl = (env.SITE_URL || 'https://healthieruk.org').replace(/\/+$/, '');
    const whenText = new Date().toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'long', timeStyle: 'short' });
    const rows = [['From', `${name} <${email}>`], ['Organisation / role', organisation], ['Sent', `${whenText}, from ${siteUrl}/contact.html`]]
      .filter(([, v]) => v);

    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [env.MAIL_TO],
        reply_to: email,
        subject: `Website enquiry from ${name}`,
        text: rows.map(([k, v]) => `${k}: ${v}`).join('\n') + `\n\n${message}\n\n(Press Reply to answer ${name}.)`,
        html: '<div style="font-family:Arial,sans-serif;font-size:14px">' +
          rows.map(([k, v]) => `<p style="margin:0 0 4px"><strong>${esc(k)}:</strong> ${esc(v)}</p>`).join('') +
          `<p style="white-space:pre-wrap;border-left:3px solid #ddd;padding-left:12px;margin:16px 0">${esc(message)}</p>` +
          `<p style="color:#666">Press Reply to answer ${esc(name)}.</p></div>`,
      }),
    });
    if (!r.ok) return json({ error: 'we could not send your message just now' }, 502);

    return json({ ok: true });
  } catch (err) {
    return json({ error: err.message || 'something went wrong' }, 500);
  }
}

export const config = { path: '/api/contact' };
