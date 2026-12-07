import { startApi } from "./api.js";
import { loadConfig } from "./config.js";

const api = await startApi(loadConfig(process.env));
console.log("API listening at " + api.url);

let stopping = false;

async function shutdown() {
  if (stopping) return;
  stopping = true;

  // Bound shutdown if an active request cannot finish.
  const deadline = setTimeout(() => process.exit(1), 10000);
  deadline.unref();

  try {
    await api.close();
    clearTimeout(deadline);
  } catch (error) {
    console.error("Shutdown failed:", error);
    process.exit(1);
  }
}

process.once("SIGINT", () => {
  void shutdown();
});
process.once("SIGTERM", () => {
  void shutdown();
});
