import { createAntigravityAdapter } from "../src/adapter.js";

async function probe(argv) {
  if (argv.some((arg) => arg !== "--history" && arg !== "--no-history")) {
    throw new Error("Usage: node scripts/probe.mjs [--history | --no-history]");
  }
  const summary = {};
  let stage = "configuration";
  let adapter;
  try {
    adapter = createAntigravityAdapter();
    stage = "probe";
    const capability = await adapter.probe();
    summary.plugin_id = capability.PluginID;
    summary.integration_mode = capability.IntegrationMode;
    summary.available = capability.Available;
    if (!capability.Available) throw new Error();

    stage = "discover";
    const discovery = await adapter.discover();
    summary.surface = discovery.Surface;
    summary.verified = discovery.Verified;
    summary.has_process = discovery.ProcessID > 0;

    stage = "listSessions";
    const sessions = await adapter.listSessions();
    summary.session_count = sessions.length;
    summary.active_session_count = sessions.filter((session) => session.Active).length;
    if (sessions.length && !argv.includes("--no-history")) {
      stage = "readHistoryStream";
      summary.history_turn_count = 0;
      const page = adapter.readHistoryStream(sessions[0], { stream_id: "probe", limit: 2, live: false });
      for await (const event of page) {
        if (event.type === "error") throw new Error();
        if (event.type === "turn") summary.history_turn_count++;
      }
    }
  } catch {
    // Native failures may contain a stderr tail, paths or conversation content.
    // Only report the stage at which the read-only check failed.
    summary.failed_stage = stage;
    process.exitCode = 1;
  } finally {
    await adapter?.close();
  }
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
}

probe(process.argv.slice(2)).catch(() => {
  process.stderr.write("Probe failed. Usage: node scripts/probe.mjs [--history | --no-history]\n");
  process.exitCode = 1;
});
