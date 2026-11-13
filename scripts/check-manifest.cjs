// Offline manifest validation against the Forge manifest JSON schema (`forge lint` needs a login; this does not).
const path = require('node:path');
const { validate } = require('@forge/manifest');

validate(false, path.resolve(__dirname, '..', 'manifest.yml')).then((r) => {
  for (const e of r.errors ?? []) console.log(`- ${e.message}`);
  console.log(r.success ? 'manifest.yml: valid' : 'manifest.yml: INVALID');
  process.exit(r.success ? 0 : 1);
});
