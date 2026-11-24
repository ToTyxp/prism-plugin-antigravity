"use strict";

const { serve } = require("@rokid-prism/pluginbridge-plugin-sdk");
const { createAntigravityAdapter } = require("./src/adapter");

async function main() {
  const adapter = createAntigravityAdapter();
  await serve(adapter);
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[antigravity-plugin] fatal: ${err && err.stack ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main };
