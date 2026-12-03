import type { NextConfig } from 'next';
const config: NextConfig = {
  serverExternalPackages: ['@electric-sql/pglite', 'pg', 'playwright', 'tesseract.js'],
  output: 'standalone',
  outputFileTracingExcludes: { '*': ['./.data/**','./artifacts/**','./.env*','./docs/**','./tests/**'] },
  outputFileTracingIncludes: { '/*': ['./node_modules/@img/**/*','./node_modules/@electric-sql/pglite/dist/**/*','./node_modules/playwright/**/*','./node_modules/playwright-core/**/*','./migrations/*.sql','./assets/ocr/**/*','./node_modules/tesseract.js/**/*','./node_modules/tesseract.js-core/**/*','./node_modules/bmp-js/**/*','./node_modules/is-url/**/*','./node_modules/node-fetch/**/*','./node_modules/whatwg-url/**/*','./node_modules/webidl-conversions/**/*','./node_modules/tr46/**/*','./node_modules/regenerator-runtime/**/*','./node_modules/wasm-feature-detect/**/*','./node_modules/zlibjs/**/*','./node_modules/idb-keyval/**/*'], '/api/**': ['./node_modules/@img/**/*','./node_modules/@electric-sql/pglite/dist/**/*','./node_modules/playwright/**/*','./node_modules/playwright-core/**/*','./migrations/*.sql','./assets/ocr/**/*','./node_modules/tesseract.js/**/*','./node_modules/tesseract.js-core/**/*','./node_modules/bmp-js/**/*','./node_modules/is-url/**/*','./node_modules/node-fetch/**/*','./node_modules/whatwg-url/**/*','./node_modules/webidl-conversions/**/*','./node_modules/tr46/**/*','./node_modules/regenerator-runtime/**/*','./node_modules/wasm-feature-detect/**/*','./node_modules/zlibjs/**/*','./node_modules/idb-keyval/**/*'] },
  poweredByHeader: false,
  async headers() { return [{ source: '/:path*', headers: [
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'same-origin' },
    { key: 'X-Frame-Options', value: 'DENY' }
  ] },{source:'/progress/:path*',headers:[{key:'Referrer-Policy',value:'no-referrer'},{key:'X-Robots-Tag',value:'noindex, nofollow, noarchive'},{key:'Cache-Control',value:'private, no-store'}]}]; }
};
export default config;
