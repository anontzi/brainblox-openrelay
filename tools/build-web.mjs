// Bundles the open relay page (web/app.js and the SDK it uses) into web/app.bundle.js, so the page needs no CDN.
//   node tools/build-web.mjs
import { build } from 'esbuild'
await build({
  entryPoints: [new URL('../web/app.js', import.meta.url).pathname],
  outfile: new URL('../web/app.bundle.js', import.meta.url).pathname,
  bundle: true, format: 'esm', minify: true, target: 'es2022', legalComments: 'eof',
  banner: { js: '// Built from web/app.js by tools/build-web.mjs. Source: https://github.com/anontzi/brainblox-openrelay' },
})
console.log('web/app.bundle.js written')
