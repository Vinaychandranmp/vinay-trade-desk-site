# Vinay Trade Desk Website

This separate branded website displays the Apps Script scanner in a native
workspace. A Cloudflare Pages Function reads the public Apps Script JSON API,
so the website can refresh scans without embedding an Apps Script page. It does
not contain broker credentials or send orders; the scanner continues to run
from Apps Script.

## Change the name or dashboard URL

Open `site-config.js` and edit:

```javascript
brandName: 'Vinay Trade Desk',
shortName: 'VTD',
appUrl: 'YOUR_APPS_SCRIPT_EXEC_URL'
```

The suggested free website address is `vinay-trade-desk.pages.dev`, subject to
availability when the project is created.

## Keep the full project in one Git repository

This project can use this structure in one GitHub repository:

```text
apps-script/       Google Apps Script source (.gs, .html, appsscript.json)
website/           Public branded website
functions/         Cloudflare Pages API bridge for the scanner
Trading.md         Project history and change record
README.md          Project documentation
```

Cloudflare publishes only `website/` as public files. The repository-level
`functions/` folder becomes the site's same-origin `/api/dashboard` endpoint.
The Apps Script source remains in Git for backup and version history, but it is
not served publicly.

## Publish free with Cloudflare Pages

1. Create a free Cloudflare account and open **Workers & Pages**.
2. Select **Create application** then **Pages**, and choose **Direct Upload**.
3. Give the project a unique name, such as `vinay-trade-desk`.
4. For **Git integration**, select the repository and use:

   ```text
   Framework preset: None
   Build command:    exit 0
   Build output:     website
   ```

5. Click **Deploy**. Cloudflare will provide an address similar to
   `vinay-trade-desk.pages.dev`.

This project requires **Git integration**, not Direct Upload, because
Cloudflare Pages Functions are used for the API bridge.

Keep **Root directory** blank (the repository root). The `functions/` folder
must be at that project root for Cloudflare to create `/api/dashboard`. The
website also has a read-only JSONP fallback to the Apps Script scanner, so an
incorrect Pages Function route no longer stops the dashboard from loading.

## Apps Script dashboard fallback

The Apps Script dashboard uses the same read-only API through JSONP for scanner
loads. This avoids a browser-side `google.script.run` failure from hiding the
actual scan results. The API permits only generated callback names and remains
read-only; paper-trading and backtest actions keep using Apps Script's standard
server call mechanism.

Cloudflare Pages supports plain static HTML and provides a project `*.pages.dev`
subdomain after deployment. Official guide:
https://developers.cloudflare.com/pages/framework-guides/deploy-anything/

## About a true custom domain

Hosting this website can be free. A domain you own, such as
`vinaytradedesk.com`, must normally be registered with a domain registrar and
is not included with free hosting. After buying one, add it under the Cloudflare
Pages project's **Custom domains** section and follow the DNS instructions:
https://developers.cloudflare.com/pages/configuration/custom-domains/

## Privacy

The site itself contains only the public Apps Script URL. Do not add a broker
API key, access token, password, PIN, or TOTP to these static website files.
