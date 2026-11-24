"use strict";

const { serve } = require("@rokid-prism/pluginbridge-plugin-sdk");
const { createAntigravityAdapter } = require("./src/adapter");

async function main() {
  const adapter = createAntigravityAdapter();
  let closing;
  function shutdown() {
    if (!closing) closing = Promise.resolve(adapter.close()).catch(() => {});
    return closing;
  }
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
  try {
    await serve(adapter);
  } finally {
    process.stdin.off("end", shutdown);
    process.stdin.off("close", shutdown);
    await shutdown();
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[antigravity-plugin] fatal: ${err && err.stack ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main };
