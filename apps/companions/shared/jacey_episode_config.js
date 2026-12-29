/* Shared Jacey-base episode endpoint. Set once after deploying the DR-AU
   episode Worker. Never put Google API keys or Drive credentials here. */
window.JaceyEpisodeConfig = Object.freeze({
  workerUrl: "" // e.g. https://dr-au-jacey-episodes.YOUR-SUBDOMAIN.workers.dev
});
