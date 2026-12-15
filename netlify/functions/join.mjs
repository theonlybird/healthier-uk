/**
 * NETLIFY COPY, generated from functions/api/join.js by
 * tools/sync-netlify-functions.js. Edit that file and re-run the script.
 *
 * POST /api/join — "Join the coalition" (join.html) and the newsletter box on
 * the home page. The form says which with a hidden `kind` field:
 *
 *   kind=join       the full membership form
 *   kind=subscribe  email only, for the newsletter
 *
 * The repository is public, so NOTHING personal is written to it. Each sign-up:
 *
 *   1. adds the main contact to the Resend contact list, with one property per
 *      choice they were offered ("consent_events" = "yes"/"no" and so on), so the
 *      list can later be exported to whichever newsletter tool is chosen.
 *      Best effort: if it fails, step 3 says so and the details are not lost.
 *   2. for an organisation that asked to be listed, writes a DRAFT member entry
 *      (published: false) holding only what they agreed to publish: name,
 *      website, region, summary, links. An editor approves it at /admin.
 *   3. emails the whole sign-up to the Healthier UK inbox (MAIL_TO). This email
 *      is the record of the sign-up AND of the consent: it quotes the exact
 *      wording of every choice the person was shown, ticked or not, with the
 *      time. If it cannot be sent the person is told, so they can try again.
 *   4. sends the main contact a short welcome email confirming their choices.
 *
 * Contacts 2 and 3 are recorded in the inbox email only. One person cannot opt
 * a colleague in to mailings, so they are not added to the contact list.
 *
 * Environment variables (Cloudflare Pages → Settings → Variables and Secrets):
 *   RESEND_API_KEY   Resend API key with Full access (the contact list needs it)
 *   MAIL_TO          where sign-ups are sent, e.g. hello@healthieruk.org
 *   MAIL_FROM        e.g. "Healthier UK <hello@healthieruk.org>" — the domain
 *                    must be verified in Resend
 *   GITHUB_TOKEN, GITHUB_REPO, GITHUB_BRANCH   only needed for member listings
 * Optional:
 *   RESEND_SEGMENT_ID  put every new contact into this Resend segment
 *   TURNSTILE_SECRET   spam protection (pair with the site key in Site settings)
 *   SITE_URL           defaults to https://healthieruk.org
 */

/**
 * Advertised limits (word counts shown on the form) are REJECTED when exceeded;
 * silent ones (maxlength in the browser) are TRUNCATED. Same rule as the
 * Casebook — see submit-casebook.js for why.
 */
const LIMITS = {
  orgName:    { chars: 120 },
  orgWebsite: { chars: 200 },
  links:      { chars: 1000 },
  summary:    { words: 800, label: 'About your work' },
  lookingFor: { words: 500, label: 'What you are looking for' },
};
const MAX_CHOICES = 20;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

const slugify = (s) =>
  s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

const countWords = (s) => (s.trim() ? s.trim().split(/\s+/).length : 0);
const isEmail = (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) && s.length <= 254;

/** YAML-safe double-quoted scalar, for single-line values. */
const yaml = (v) => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ') + '"';

/** YAML block scalar for long text: every line indented, so nothing in it reads as YAML. */
const yamlBlock = (key, value) => {
  const lines = String(value).replace(/\r\n/g, '\n').replace(/\t/g, '  ').split('\n');
  return `${key}: |-\n` + lines.map((l) => '  ' + l.replace(/\s+$/, '')).join('\n');
};

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const toBase64 = (bytes) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
};
const encodeText = (text) => toBase64(new TextEncoder().encode(text));

class GitHub {
  constructor(env) {
    this.repo = env.GITHUB_REPO;
    this.branch = env.GITHUB_BRANCH || 'main';
    this.headers = {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'healthier-uk-submissions',
      'content-type': 'application/json',
    };
  }

  async get(path) {
    const r = await fetch(
      `https://api.github.com/repos/${this.repo}/contents/${encodeURI(path)}?ref=${this.branch}`,
      { headers: this.headers }
    );
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`GitHub read failed (${r.status})`);
    return r.json();
  }

  async put(path, base64, message) {
    const r = await fetch(
      `https://api.github.com/repos/${this.repo}/contents/${encodeURI(path)}`,
      {
        method: 'PUT',
        headers: this.headers,
        body: JSON.stringify({ message, content: base64, branch: this.branch }),
      }
    );
    if (!r.ok) throw new Error(`GitHub write failed (${r.status})`);
    return r.json();
  }
}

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

// ---------------------------------------------------------------- Resend
async function resend(env, path, body, method = 'POST') {
  const r = await fetch('https://api.resend.com' + path, {
    method,
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { message: text }; }
  if (!r.ok) {
    const err = new Error(data.message || data.error || `Resend error ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return data;
}

const sendMail = (env, { to, subject, html, text, replyTo }) =>
  resend(env, '/emails', {
    from: env.MAIL_FROM,
    to: Array.isArray(to) ? to : [to],
    subject,
    html,
    text,
    ...(replyTo ? { reply_to: replyTo } : {}),
  });

/**
 * Add or update one contact. A custom property has to exist in Resend before a
 * contact can carry it, so if the first attempt is refused over properties we
 * create them (harmless if they already exist) and try once more. A contact who
 * is already on the list is updated instead.
 */
async function upsertContact(env, contact) {
  const create = () => resend(env, '/contacts', {
    ...contact,
    ...(env.RESEND_SEGMENT_ID ? { segments: [{ id: env.RESEND_SEGMENT_ID }] } : {}),
  });
  const update = () => resend(env, `/contacts/${encodeURIComponent(contact.email)}`, contact, 'PATCH');

  const attempt = async () => {
    try {
      await create();
      return 'added';
    } catch (err) {
      if (/propert/i.test(err.message)) throw err;
      if (err.status === 409 || /already exist/i.test(err.message)) {
        await update();
        return 'updated';
      }
      throw err;
    }
  };

  try {
    return await attempt();
  } catch (err) {
    if (!/propert/i.test(err.message)) throw err;
    for (const key of Object.keys(contact.properties || {})) {
      try { await resend(env, '/contact-properties', { key, type: 'string' }); } catch (e) { /* exists */ }
    }
    return attempt();
  }
}

async function freeSlug(gh, base) {
  for (let n = 1; n <= 50; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    if (!(await gh.get(`src/members/${slug}.md`))) return slug;
  }
  throw new Error('could not find a free filename for this member');
}

const splitName = (name) => {
  const parts = name.trim().split(/\s+/);
  return { first_name: parts[0] || '', last_name: parts.slice(1).join(' ') };
};

/** A table of label/value rows, as HTML and as plain text. */
function table(rows) {
  const shown = rows.filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '');
  return {
    html: '<table cellpadding="6" style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:14px">' +
      shown.map(([k, v]) =>
        `<tr><th align="left" valign="top" style="border-bottom:1px solid #ddd;width:200px">${esc(k)}</th>` +
        `<td style="border-bottom:1px solid #ddd;white-space:pre-wrap">${esc(v)}</td></tr>`).join('') +
      '</table>',
    text: shown.map(([k, v]) => `${k}:\n${v}`).join('\n\n'),
  };
}

export default async function handler(request) {
  const env = process.env;
  try {
    if (!env.RESEND_API_KEY || !env.MAIL_TO || !env.MAIL_FROM) {
      return json({ error: 'the sign-up service is not set up yet' }, 503);
    }

    const form = await request.formData();
    const field = (n) => (form.get(n) || '').toString().trim();

    // A field people never see. Anything that fills it in is a bot: say thank
    // you and do nothing, so it learns nothing.
    if (field('hp_extra')) return json({ ok: true });

    const ok = await verifyTurnstile(
      env, field('cf-turnstile-response'), request.headers.get('x-nf-client-connection-ip')
    );
    if (!ok) return json({ error: 'spam check failed, please reload and try again' }, 400);

    const kind = field('kind') === 'subscribe' ? 'subscribe' : 'join';
    const siteUrl = (env.SITE_URL || 'https://healthieruk.org').replace(/\/+$/, '');
    const when = new Date();
    const whenText = when.toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'long', timeStyle: 'short' });

    // ---- choices: every one they were offered, and whether they ticked it ---
    // The form sends offered_<key> = wording for every box on the page, and
    // comms_<key> for the ticked ones, so the record holds the exact words.
    const choices = [];
    for (const [name, value] of form.entries()) {
      if (!name.startsWith('offered_')) continue;
      const key = name.slice(8);
      if (!/^[a-z0-9_]{1,30}$/.test(key) || choices.length >= MAX_CHOICES) continue;
      choices.push({ key, label: String(value).slice(0, 200), yes: form.get('comms_' + key) !== null });
    }

    // ---- the people ----------------------------------------------------------
    const contacts = [];
    for (let i = 1; i <= 3; i++) {
      const name = field(`name${i}`).slice(0, 100);
      const email = field(`email${i}`).slice(0, 254).toLowerCase();
      const role = field(`role${i}`).slice(0, 100);
      if (!name && !email) continue;
      if (!email || !isEmail(email)) {
        return json({ error: i === 1 ? 'please give a valid email address' : `the email address for contact ${i} does not look right` }, 400);
      }
      if (!name && kind === 'join') return json({ error: `please give a name for contact ${i}` }, 400);
      contacts.push({ name, email, role });
    }
    if (!contacts.length || !field('email1')) return json({ error: 'please give your email address' }, 400);
    const main = contacts[0];

    // ---- the rest of the form --------------------------------------------------
    const values = {};
    for (const [name, rule] of Object.entries(LIMITS)) {
      const raw = field(name);
      if (rule.chars) {
        values[name] = raw.slice(0, rule.chars);
      } else {
        if (countWords(raw) > rule.words) return json({ error: `${rule.label} is over ${rule.words} words` }, 400);
        values[name] = raw;
      }
    }

    const joiningAs = kind === 'subscribe' ? 'newsletter'
      : field('joiningAs') === 'individual' ? 'individual' : 'organisation';
    if (joiningAs === 'organisation' && !values.orgName) {
      return json({ error: 'please give the name of your organisation' }, 400);
    }
    if (joiningAs !== 'organisation') { values.orgName = ''; values.orgWebsite = ''; }

    let website = values.orgWebsite;
    if (website && !/^https?:\/\//i.test(website)) website = 'https://' + website;
    if (website && !/^https?:\/\/[^\s/]+\.[^\s]+$/i.test(website)) {
      return json({ error: 'the website address does not look right' }, 400);
    }

    let region = field('region');
    if (region && !/^[a-z0-9-]{1,40}$/.test(region)) region = '';
    const regionName = field('regionName').slice(0, 80);

    const wantsListing = joiningAs === 'organisation' && form.get('listing') !== null;
    const listingWording = field('listingWording').slice(0, 300);

    // ---- 1. contact list (best effort) ------------------------------------------
    const properties = {
      joined_as: joiningAs,
      joined_on: when.toISOString().slice(0, 10),
      source: kind === 'subscribe' ? 'newsletter-box' : 'join-form',
    };
    if (values.orgName) properties.organisation = values.orgName;
    if (region) properties.region = region;
    for (const c of choices) properties['consent_' + c.key] = c.yes ? 'yes' : 'no';

    let listStatus;
    try {
      const result = await upsertContact(env, {
        email: main.email,
        ...splitName(main.name),
        // Someone who ticked nothing must never receive a broadcast.
        unsubscribed: !choices.some((c) => c.yes),
        properties,
      });
      listStatus = result === 'added' ? 'Added to the contact list.' : 'Already on the contact list, so their entry was updated.';
    } catch (err) {
      listStatus = `NOT added to the contact list (${err.message}). Please add them by hand.`;
    }

    // ---- 2. draft member listing -------------------------------------------
    let listingStatus = wantsListing ? '' : 'Not requested.';
    if (wantsListing) {
      if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) {
        listingStatus = 'Requested, but the website is not set up to create listings. Please add it by hand under Members at /admin.';
      } else {
        try {
          const gh = new GitHub(env);
          const slug = await freeSlug(gh, slugify(values.orgName) || 'member');
          const frontMatter = [
            '---',
            'published: false',
            `name: ${yaml(values.orgName)}`,
            website ? `website: ${yaml(website)}` : '',
            region ? `region: ${yaml(region)}` : '',
            values.summary ? yamlBlock('summary', values.summary) : '',
            values.links ? yamlBlock('links', values.links) : '',
            `date: ${when.toISOString().slice(0, 10)}`,
            `submittedAt: ${yaml(when.toISOString())}`,
            '---',
          ].filter(Boolean).join('\n') + '\n';
          await gh.put(`src/members/${slug}.md`, encodeText(frontMatter),
            `Members: "${values.orgName}" (awaiting review)`);
          listingStatus = `Requested. A draft is waiting under "Members — awaiting review" at ${siteUrl}/admin/`;
        } catch (err) {
          listingStatus = `Requested, but the draft could not be created (${err.message}). Please add it by hand under Members at /admin.`;
        }
      }
    }

    // ---- 3. the record, to the inbox -------------------------------------------
    const ticked = choices.filter((c) => c.yes);
    const consentLines = choices.length
      ? choices.map((c) => `${c.yes ? '[x]' : '[ ]'} ${c.label}`).join('\n')
      : '(no choices were shown)';

    const rows = kind === 'subscribe'
      ? [
          ['Email', main.email],
          ['Signed up', `${whenText}, using the newsletter box on the home page`],
          ['Consent', consentLines],
          ['Contact list', listStatus],
        ]
      : [
          ['Joining as', joiningAs === 'organisation' ? 'An organisation' : 'An individual'],
          ['Organisation', values.orgName],
          ['Website', website],
          ['Region', regionName || region],
          ...contacts.flatMap((c, i) => [[`Contact ${i + 1}`, [c.name, c.role, c.email].filter(Boolean).join('\n')]]),
          ['Joined', `${whenText}, using the form at ${siteUrl}/join.html`],
          ['Contact choices (main contact only)', consentLines],
          ['Listing on the members page', wantsListing ? `${listingWording ? `Ticked: "${listingWording}"\n` : ''}${listingStatus}` : listingStatus],
          ['About their work', values.summary],
          ['Links', values.links],
          ['What they are looking for', values.lookingFor],
          ['Contact list', listStatus],
          ...(contacts.length > 1 ? [['Other contacts', 'Recorded here only. They have not been added to the contact list or opted in to anything.']] : []),
        ];

    const t = table(rows);
    const subject = kind === 'subscribe'
      ? `Newsletter sign-up: ${main.email}`
      : `New member: ${values.orgName || main.name}`;

    try {
      await sendMail(env, {
        to: env.MAIL_TO,
        replyTo: main.email,
        subject,
        html: `<p style="font-family:Arial,sans-serif">Reply to this email to write to ${esc(main.name || main.email)}.</p>${t.html}`,
        text: `Reply to this email to write to ${main.name || main.email}.\n\n${t.text}`,
      });
    } catch (err) {
      return json({ error: 'we could not record your sign-up just now' }, 502);
    }

    // ---- 4. welcome email (best effort) ---------------------------------------
    try {
      const listText = ticked.length
        ? 'You asked to hear from us about:\n' + ticked.map((c) => `- ${c.label}`).join('\n')
        : 'You did not tick any updates, so we will only contact you about your membership.';
      const body = kind === 'subscribe'
        ? `Thank you for signing up to the Healthier UK newsletter.\n\nTo stop receiving it, use the unsubscribe link in any newsletter, or simply reply to this email.`
        : [
            `Dear ${main.name || 'friend'},`,
            `Thank you for joining Healthier UK${values.orgName ? ` on behalf of ${values.orgName}` : ''}.`,
            listText,
            wantsListing ? 'We will check your entry for the members page and add it soon.' : '',
            'To change any of this, just reply to this email.',
          ].filter(Boolean).join('\n\n');
      const footer = `\n\nHealthier UK\n${siteUrl}\nHow we use your details: ${siteUrl}/privacy.html`;
      await sendMail(env, {
        to: main.email,
        replyTo: env.MAIL_TO,
        subject: kind === 'subscribe' ? "You're signed up to the Healthier UK newsletter" : 'Welcome to Healthier UK',
        text: body + footer,
        html: (body + footer).split('\n\n').map((p) =>
          `<p style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5">${esc(p).replace(/\n/g, '<br>')}</p>`).join(''),
      });
    } catch (err) { /* the sign-up is recorded; a missing welcome email is not worth an error */ }

    return json({ ok: true });
  } catch (err) {
    return json({ error: err.message || 'something went wrong' }, 500);
  }
}

export const config = { path: '/api/join' };
