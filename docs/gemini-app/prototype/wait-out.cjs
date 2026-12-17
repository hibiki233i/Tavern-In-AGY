// usage: node wait-out.cjs <outFile> <timeoutSec> — exits when outFile appears (or on timeout).
const fs = require('node:fs');
const [file, sec = '300'] = process.argv.slice(2);
const start = Date.now();
const t = setInterval(() => {
  if (fs.existsSync(file)) { clearInterval(t); console.log('OUT after', ((Date.now() - start) / 1000).toFixed(1), 's'); process.exit(0); }
  if (Date.now() - start > Number(sec) * 1000) { clearInterval(t); console.log('TIMEOUT'); process.exit(3); }
}, 1000);
