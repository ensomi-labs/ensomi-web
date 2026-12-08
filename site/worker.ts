// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

import { ChartScheduler, GenerationPhase, decodeAudioBytes, decodeAudioWav, loadModels, localFilesSource, prepare, urlSource, type FileSource, type GenerateChartRequest, type GenerationResult, type Models, type Prepared } from '@ensomi/runtime';
import { PRECISE, precise } from './precise.js';
import { maniaStar } from './star.js';

/** Generation worker: decodes chosen songs with the Wasm core's Symphonia decoder, loads the model once, runs each
 * song's audio stages as soon as the model and the song are both ready, and generates charts from them when asked. */
const ORT_WASM = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/dist/';
// The runtime's Wasm core and its resampler tables, copied beside this script by `npm run build:site`.
const CORE = new URL('ensomi-runtime.wasm', self.location.href), RESAMPLER = urlSource(new URL('resampler/', self.location.href).href);
// Model files are cached by URL under this name; change it when the model URL or the files behind it change. Loading
// deletes the caches of other names, such as `ensomi-r2@r2-1.0`, which held the same files from the tag before.
const CACHE = 'ensomi-r2@r2-1.0.1';
// WebAssembly threads need cross-origin isolation (public/_headers). Next to WebGPU, WebAssembly runs only the
// per-row graphs, which are fastest on two threads; on its own it also runs BeatThis, which gains up to four.
const threads = (backend: 'webgpu' | 'wasm') => self.crossOriginIsolated ? Math.min(backend === 'webgpu' ? 2 : 4, navigator.hardwareConcurrency) : 1;

type LoadRequest = { files?: File[]; base: string };

let models: Models | undefined, activeBackend: 'webgpu' | 'wasm' = 'wasm', webgpuFailed = false, loadRequest: LoadRequest | undefined;
// Mono PCM decoded most recently by the Wasm core, kept here so `prepare` does not copy it through the main thread.
let decoded: { id: number; samples: Float32Array; sampleRate: number } | undefined;
// The song prepared last, by the page's id for it; generations start from its Prepared.
let song: { id: number; prepared: Promise<Prepared> } | undefined;
const post = (message: unknown, transfer: Transferable[] = []) => postMessage(message, { transfer });

// Loading, preparing and generating take turns in the order the page asked, so that they never share the graphs.
let queue: Promise<unknown> = Promise.resolve();
function turn<T>(task: () => Promise<T>) {
    const next = queue.then(task);
    queue = next.catch(() => undefined);
    return next;
}

/** Reads model files through the Cache API, downloading (with progress) only what is missing. */
function cachedSource(base: string, silent = false): FileSource {
    return async (path) => {
        const url = new URL(path, base).href;
        const cache = await self.caches?.open(CACHE).catch(() => undefined);
        const hit = await cache?.match(url);
        if (hit) {
            const bytes = new Uint8Array(await hit.arrayBuffer());
            if (!silent)
                post({ type: 'file', path, loaded: bytes.length, size: bytes.length, cached: true });
            return bytes;
        }
        // Hugging Face's CDN answers a Referer on workers.dev, where the Previews are, with a 404 without CORS headers.
        const response = await fetch(url, { referrerPolicy: 'no-referrer' });
        // A missing file rejects with code 'ENOENT', as the runtime's own sources do: a model without
        // ensomi-package.json then loads from its runtime.json.
        if (response.status === 404)
            throw Object.assign(new Error(`Missing model file: ${path}`), { code: 'ENOENT' });
        if (!response.ok || !response.body)
            throw new Error(`Model download failed: ${path} (HTTP ${response.status})`);
        const size = Number(response.headers.get('content-length')) || 0, chunks: Uint8Array[] = [], reader = response.body.getReader();
        let loaded = 0, reported = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            loaded += value.length;
            if (!silent && performance.now() - reported > 100) {
                reported = performance.now();
                post({ type: 'file', path, loaded, size, cached: false });
            }
        }
        const bytes = new Uint8Array(loaded);
        let at = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, at);
            at += chunk.length;
        }
        if (!silent)
            post({ type: 'file', path, loaded, size: loaded, cached: false });
        await cache?.put(url, new Response(bytes));
        return bytes;
    };
}

function loadFor(backend: 'webgpu' | 'wasm', req: LoadRequest, silent = false) {
    const source = req.files ? localFilesSource(req.files) : cachedSource(req.base, silent);
    return loadModels(source, { backend, core: CORE, runtimeSource: RESAMPLER, wasm: { wasmPaths: ORT_WASM, numThreads: threads(backend) } });
}

async function webgpuAdapter() {
    try {
        return Boolean(await (navigator as any).gpu?.requestAdapter());
    }
    catch {
        return false;
    }
}

type SongFile = { name: string; bytes: Uint8Array };

/** One whole chart of the prepared song. */
async function chart(prepared: Prepared, request: GenerateChartRequest, audio: SongFile) {
    const scheduler = await ChartScheduler.create(models!, prepared, request, { mode: 'whole-chart', audio });
    try {
        scheduler.start(0);
        for (;;) {
            const action = await scheduler.work();
            if (action.kind === 'done') return action.result!;
        }
    }
    finally {
        scheduler.free();
    }
}

/** Precise difficulty (site/precise.ts): charts of the prepared song until one measures close enough to the star the
 * request asks for, each measured as the page measures its result. A try changes the request's whole-song star, kept
 * within `range`, the star slider's, and its seed, and nothing else, so sections keep their own targets. Gives the
 * closest chart as the runtime made it, whose `.osu` and receipt record the star and seed of its own try, with every
 * try and the seconds they took together. */
async function closestChart(prepared: Prepared, request: GenerateChartRequest, audio: SongFile, range: [number, number]) {
    const start = performance.now();
    let made: GenerationResult | undefined, result: GenerationResult | undefined;
    const { best, tries } = await precise(request.star, request.seed ?? 0, range, async (star, seed, k) => {
        post({ type: 'try', index: k + 1, of: PRECISE.tries });
        made = await chart(prepared, { ...request, star, seed }, audio);
        return maniaStar(made.chart.objects);
    }, () => { result = made; });
    return { result: result!, precise: { tries, best: best.k, seconds: (performance.now() - start) / 1000 } };
}

onmessage = async ({ data }: MessageEvent) => {
    try {
        if (data.type === 'decode') {
            try {
                const out = await decodeAudioBytes(data.bytes, { name: data.name, core: CORE });
                decoded = { id: data.id, samples: out.samples, sampleRate: out.sampleRate };
                post({ type: 'decoded', id: data.id, durationMs: out.durationMs, info: out.info });
            }
            catch (error: any) {
                post({ type: 'decode-error', id: data.id, unsupported: error?.code === 'UNSUPPORTED_AUDIO', message: error instanceof Error ? error.message : String(error) });
            }
        }
        else if (data.type === 'wav') {
            try {
                const wav = await decodeAudioWav(data.bytes, { name: data.name, core: CORE });
                post({ type: 'wav', id: data.id, wav }, [wav.buffer]);
            }
            catch (error) {
                post({ type: 'wav-error', id: data.id, message: error instanceof Error ? error.message : String(error) });
            }
        }
        else if (data.type === 'load') {
            song = undefined;
            await turn(async () => {
                const start = performance.now(), req: LoadRequest = { files: data.files, base: String(data.base) };
                await models?.dispose().catch(() => undefined);
                models = undefined;
                await self.caches?.keys().then((names) => Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name)))).catch(() => undefined);
                let backend: 'webgpu' | 'wasm' = data.backend !== 'wasm' && !webgpuFailed && await webgpuAdapter() ? 'webgpu' : 'wasm';
                try {
                    models = await loadFor(backend, req);
                }
                catch (error) {
                    if (backend === 'wasm')
                        throw error;
                    // An adapter does not guarantee a working device or session; WebAssembly needs neither.
                    webgpuFailed = true;
                    backend = 'wasm';
                    models = await loadFor(backend, req);
                }
                activeBackend = backend;
                loadRequest = req;
                post({ type: 'loaded', capabilities: models.capabilities, provider: backend, threads: threads(backend), seconds: (performance.now() - start) / 1000 });
            });
        }
        else if (data.type === 'prepare') {
            const hit = decoded?.id === data.songId ? decoded : undefined;
            const samples: Float32Array | undefined = data.pcm ?? hit?.samples;
            const rate: number | undefined = data.rate ?? hit?.sampleRate;
            if (!samples || !rate)
                throw new Error('Song audio is not available');
            const marks: number[] = [];
            const prepared = turn(async () => {
                if (!models)
                    throw new Error('Model is not loaded');
                const runPrepare = () => {
                    marks.length = 0;
                    return prepare(models!, samples, rate, { onProgress: ({ phase }) => {
                        marks[phase] = performance.now();
                        post({ type: 'phase', id: data.id, phase });
                    } });
                };
                try {
                    return await runPrepare();
                }
                catch (error) {
                    if (activeBackend !== 'webgpu' || !loadRequest)
                        throw error;
                    // BeatThis compiles its WebGPU compute pipelines on the first run; reload on WebAssembly if that fails.
                    webgpuFailed = true;
                    activeBackend = 'wasm';
                    const start = performance.now();
                    await models?.dispose().catch(() => undefined);
                    models = undefined;
                    try {
                        models = await loadFor('wasm', loadRequest, true);
                    }
                    catch (loadError) {
                        throw Object.assign(loadError instanceof Error ? loadError : new Error(String(loadError)), { during: 'load' });
                    }
                    post({ type: 'backend', provider: 'wasm', threads: threads('wasm'), seconds: (performance.now() - start) / 1000 });
                    return await runPrepare();
                }
            });
            song = { id: data.id, prepared };
            await prepared;
            // The stages' own times, which a receipt from a Prepared leaves out: PCM preparation, then the timing stages.
            post({ type: 'prepared', id: data.id, seconds: { pcm: (marks[GenerationPhase.TIMING] - marks[GenerationPhase.LOADING]) / 1000, timing: (performance.now() - marks[GenerationPhase.TIMING]) / 1000 } });
        }
        else if (data.type === 'generate') {
            if (!song || song.id !== data.prepId)
                throw new Error('Prepared timing is no longer active');
            const prepared = song.prepared;
            const done = await turn(async () => data.precise ? closestChart(await prepared, data.request, data.audio, data.precise) : { result: await chart(await prepared, data.request, data.audio) });
            post({ type: 'result', ...done }, done.result.osz ? [done.result.osz.buffer] : []);
        }
    }
    catch (error: any) {
        post({ type: 'error', during: error?.during ?? data.type, id: data.id, message: error instanceof Error ? error.message : `ONNX Runtime stopped with error ${String(error)}` });
    }
};
