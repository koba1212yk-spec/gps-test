// Runs the engine off the main thread.
// Based on Negs web/worker.js (GPL-3.0, https://github.com/noahhaasis/negs),
// modified for フィルムさがし: the WASM binary ships gzip+base64-packed in
// assets/engine.gz.b64 (the publishing route accepts text files only), and
// the rayon threads build is not included (GitHub Pages cannot set the
// COOP/COEP headers it needs).
import { client } from "./engine.js";

let started, engine, wasm;

async function gunzipBase64(url) {
  const text = await (await fetch(url)).text();
  const bin = atob(text.replace(/\s/g, ""));
  const gz = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function start(kind, threads, instance) {
  wasm = await import("./pkg/spektrafilm_wasm.js");
  const bytes = await gunzipBase64(new URL("assets/engine.gz.b64", import.meta.url));
  await wasm.default(bytes);
  wasm.setInstance(instance);
  engine = client(wasm, kind);
  await engine.start();
  return { backend: engine.backend(), threads: 1 };
}

onmessage = async ({ data: { id, method, args } }) => {
  if (method === "dispose") return close();
  try {
    if (method === "init") return postMessage({ id, result: await (started = start(...args)) });
    await started;
    const result = await engine[method](...args);
    postMessage({ id, result }, [result?.rgba?.buffer, result?.scan?.buffer].filter(Boolean));
  } catch (e) {
    postMessage({ id, error: String(e?.message ?? e), code: e?.code, crashed: e instanceof WebAssembly.RuntimeError });
  }
};
