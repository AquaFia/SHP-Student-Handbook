/* Shared Jacey-base episode endpoint. Set once after deploying the DR-AU
   episode Worker. Never put Google API keys or Drive credentials here. */
window.JaceyEpisodeConfig = Object.freeze({
  workerUrl: "https://shp-google-drive.aquafia1247.workers.dev/"
});
