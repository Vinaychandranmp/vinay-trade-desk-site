# Vinay Trade Desk Website

This separate static website displays the existing Apps Script trading dashboard
inside a branded workspace. It does not contain broker credentials or send
orders; the scanner continues to run from Apps Script.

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
Trading.md         Project history and change record
README.md          Project documentation
```

Cloudflare publishes only `website/`. The Apps Script source remains in Git for
backup and version history, but it is not served as part of the public site.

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

   For **Direct Upload**, upload the files inside this `website` folder, with
   `index.html` at the top level of the upload instead.
5. Click **Deploy**. Cloudflare will provide an address similar to
   `vinay-trade-desk.pages.dev`.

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
