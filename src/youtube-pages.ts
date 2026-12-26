// The few pages the channel's owner sees. Plain HTML without scripts, readable on a phone.
import type { Response } from 'express';
import { createHash } from 'node:crypto';

import { withoutDashes } from './dashes.ts';

const STYLE = `
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#1a1a1a;font:17px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{background:#112241;color:#fff;padding:18px 20px;font-weight:700;font-size:18px;border-bottom:4px solid #ffb13d}
main{max-width:620px;margin:0 auto;padding:28px 20px 48px}
h1{font-size:26px;line-height:1.25;margin:0 0 16px;color:#112241;overflow-wrap:anywhere}
p,li{margin:0 0 12px;overflow-wrap:anywhere}
ul{padding-left:22px;margin:0 0 20px}
button{width:100%;min-height:52px;padding:12px 20px;border:0;border-radius:2px;background:#112241;color:#fff;font:inherit;font-weight:700;cursor:pointer}
button:focus-visible{outline:3px solid #ffb13d;outline-offset:3px}
.small{font-size:15px;color:#4a4a4a;margin-top:16px}
`;
const STYLE_HASH = createHash('sha256').update(STYLE).digest('base64');

export const escapeHtml = (text: string) => withoutDashes(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** `googleOrigin`: browsers check form-action again when the form's answer sends them on to Google. */
export function sendPage(res: Response, status: number, title: string, body: string, googleOrigin: string) {
  res.status(status).set({
    'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; form-action 'self' ${googleOrigin}; base-uri 'none'; frame-ancestors 'none'`,
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    'Cache-Control': 'no-store',
  }).type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} | CNBC-SPX</title>
<style>${STYLE}</style>
</head>
<body>
<header>CNBC-SPX video site</header>
<main>
<h1>${escapeHtml(title)}</h1>
${body}
</main>
</body>
</html>`);
}

/** The path is safe to insert: the caller has checked the token's characters. */
export const startButton = (startPath: string, label: string) =>
  `<form method="post" action="${startPath}"><button type="submit">${label}</button></form>`;

export const inviteBody = (startPath: string) => `
<p>The CNBC-SPX video site asks to read the captions of the videos on the YouTube channel <strong>CNBC Africa - SPX</strong>, to prepare the written transcripts it shows beside those videos.</p>
<ul>
<li><strong>It only reads captions.</strong> The site never uploads, changes or deletes anything on YouTube.</li>
<li><strong>Google's screen will say more than that.</strong> It will mention managing your YouTube account, because Google has no option for captions only.</li>
<li><strong>Choose the CNBC Africa - SPX channel</strong> when Google asks which account or channel to use. It must be the channel's own account; being invited to manage the channel is not enough.</li>
<li><strong>You can end this at any time</strong> in your Google Account settings, under third-party apps and services.</li>
</ul>
${startButton(startPath, 'Continue to Google')}
<p class="small">You do not need an account here, and this site never sees your password. If you did not expect this request, close this page; nothing happens.</p>`;
