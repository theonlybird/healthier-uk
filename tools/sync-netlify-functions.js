/**
 * Regenerate the Netlify copies of the form functions from the Cloudflare ones.
 *
 *   node tools/sync-netlify-functions.js
 *
 * The site is hosted on Cloudflare Pages, whose functions live in functions/api/.
 * The Netlify copies in netlify/functions/ are kept only so that hosting stays
 * reversible. The two differ just in the wrapper: Cloudflare exports
 * onRequestPost({ request, env }); Netlify exports a default handler, reads
 * process.env, and names its client-IP header differently. Everything else is
 * the same code, so the copies are generated rather than edited by hand.
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const names = ['submit', 'submit-casebook', 'join', 'contact'];

for (const name of names) {
  const src = fs.readFileSync(path.join(root, 'functions/api', `${name}.js`), 'utf8');
  const wrapper = 'export async function onRequestPost({ request, env }) {';
  if (!src.includes(wrapper)) throw new Error(`${name}.js: wrapper not found`);

  const out = src
    .replace('/**\n', `/**\n * NETLIFY COPY, generated from functions/api/${name}.js by\n * tools/sync-netlify-functions.js. Edit that file and re-run the script.\n *\n`)
    .replace(wrapper, 'export default async function handler(request) {\n  const env = process.env;')
    .replace(/request\.headers\.get\('cf-connecting-ip'\)/g, "request.headers.get('x-nf-client-connection-ip')")
    + `\nexport const config = { path: '/api/${name}' };\n`;

  fs.writeFileSync(path.join(root, 'netlify/functions', `${name}.mjs`), out);
  console.log(`netlify/functions/${name}.mjs`);
}
