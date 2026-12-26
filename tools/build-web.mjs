// Bundles the open relay page (web/app.js and the SDK it uses) into web/app.bundle.js, so the page needs no CDN,
// and the SDK alone into web/openrelay-sdk.js for other apps.
//   node tools/build-web.mjs
import { build } from 'esbuild'
await build({
  entryPoints: [new URL('../web/app.js', import.meta.url).pathname],
  outfile: new URL('../web/app.bundle.js', import.meta.url).pathname,
  bundle: true, format: 'esm', minify: true, target: 'es2022', legalComments: 'eof',
  banner: { js: '// Built from web/app.js by tools/build-web.mjs. Source: https://github.com/anontzi/brainblox-openrelay' },
})
console.log('web/app.bundle.js written')
// The SDK on its own, for other apps (the Brainblox bunker copies it).
await build({
  entryPoints: [new URL('../sdk/browser.mjs', import.meta.url).pathname],
  outfile: new URL('../web/openrelay-sdk.js', import.meta.url).pathname,
  bundle: true, format: 'esm', minify: true, target: 'es2022', legalComments: 'eof',
  banner: { js: '// Brainblox open relay SDK, built from sdk/browser.mjs by tools/build-web.mjs. Source: https://github.com/anontzi/brainblox-openrelay' },
})
console.log('web/openrelay-sdk.js written')
