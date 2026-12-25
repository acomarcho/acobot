// Voice input: speech models that are downloaded once, and takes that turn speech into words. The models run in this
// process, on this computer, so nothing said leaves it.
import type { SpeechModel, VoiceModels, VoiceTake } from '@acobot/shared';
import { VOICE_MAX_MS } from '@acobot/shared';
import { createWriteStream, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import sherpa from 'sherpa-onnx-node';

// What one take feeds with, and where it gets words from. Tests use a fake, so they never download a model.
export type Detector = {
  accept(samples: Float32Array): void;
  // Whether a speech segment has ended and waits to be taken.
  ready(): boolean;
  take(): Float32Array;
  flush(): void;
};
export type Engine = {
  detector(model: Model, folder: string): Detector;
  transcribe(model: Model, folder: string, samples: Float32Array): Promise<string>;
};

// `urls` are the sites that have the file, tried in order until one gives it at its size.
type File = { name: string; bytes: number; urls: string[] };
// A model and the files it is made of. `bytes` is their size together, copied from Hugging Face.
export type Model = SpeechModel & { kind: 'parakeet' | 'sense-voice' | 'whisper'; folder: string; files: File[] };

// Hugging Face, then a mirror of it with the same paths, for when Hugging Face refuses or is down.
const SITES = ['https://huggingface.co', 'https://hf-mirror.com'];
// Silero finds where speech starts and stops. It is small and the same for every model, so it comes with acobot
// instead of being downloaded: the link it was downloaded from stopped working once.
export const VAD = {
  path: fileURLToPath(new URL('../assets/silero_vad.onnx', import.meta.url)),
  bytes: 643854,
};

// The models Settings offers, like Hex's list. Sizes are the int8 files' own, from Hugging Face's file list.
const CATALOG: {
  id: string;
  name: string;
  kind: Model['kind'];
  repo: string;
  folder: string;
  languages: string;
  files: [name: string, bytes: number][];
}[] = [
  {
    id: 'parakeet-v3',
    name: 'Parakeet v3',
    kind: 'parakeet',
    repo: 'csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
    folder: 'parakeet-tdt-0.6b-v3-int8',
    languages: '25 languages, heard by the model itself',
    files: [
      ['encoder.int8.onnx', 653312901],
      ['decoder.int8.onnx', 11845274],
      ['joiner.int8.onnx', 6355277],
      ['tokens.txt', 93939],
    ],
  },
  {
    id: 'sense-voice',
    name: 'SenseVoice',
    kind: 'sense-voice',
    repo: 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17',
    folder: 'sense-voice-zh-en-ja-ko-yue-int8',
    languages: 'Chinese, Japanese, Korean, English',
    files: [
      ['model.int8.onnx', 239233841],
      ['tokens.txt', 315894],
    ],
  },
  {
    id: 'whisper-base-en',
    name: 'Whisper base.en',
    kind: 'whisper',
    repo: 'csukuangfj/sherpa-onnx-whisper-base.en',
    folder: 'whisper-base.en-int8',
    languages: 'English only',
    files: [
      ['base.en-encoder.int8.onnx', 29120534],
      ['base.en-decoder.int8.onnx', 130669978],
      ['base.en-tokens.txt', 835554],
    ],
  },
];

export const MODELS: Model[] = CATALOG.map(({ files, repo, ...model }) => ({
  ...model,
  files: files.map(([name, bytes]) => ({
    name,
    bytes,
    urls: SITES.map((site) => `${site}/${repo}/resolve/main/${name}`),
  })),
  bytes: files.reduce((n, [, bytes]) => n + bytes, 0),
}));

// The recognizer's settings for a model: which files it loads, by kind.
function configOf(model: Model, folder: string) {
  const path = (name: string) => join(folder, name);
  const common = { numThreads: 2, provider: 'cpu', debug: 0 };
  if (model.kind === 'parakeet')
    return {
      ...common,
      modelType: 'nemo_transducer',
      tokens: path('tokens.txt'),
      transducer: {
        encoder: path('encoder.int8.onnx'),
        decoder: path('decoder.int8.onnx'),
        joiner: path('joiner.int8.onnx'),
      },
    };
  if (model.kind === 'sense-voice')
    return {
      ...common,
      tokens: path('tokens.txt'),
      senseVoice: { model: path('model.int8.onnx'), useInverseTextNormalization: 1 },
    };
  return {
    ...common,
    tokens: path('base.en-tokens.txt'),
    whisper: { encoder: path('base.en-encoder.int8.onnx'), decoder: path('base.en-decoder.int8.onnx') },
  };
}

// The models are kept one at a time: each is a few hundred MB, and the take uses the picked one throughout.
// What is kept is the load itself, off the main thread, so takes that need the model meanwhile wait for the same one.
const loaded = new Map<string, Promise<InstanceType<typeof sherpa.OfflineRecognizer>>>();
// No sentence can be heard without the model, unlike one that fails on its own.
class ModelError extends Error {}
const recognizerFor = (model: Model, folder: string) => {
  const cached = loaded.get(model.id);
  if (cached) return cached;
  for (const id of loaded.keys()) loaded.delete(id);
  const created = sherpa.OfflineRecognizer.createAsync({
    featConfig: { sampleRate: 16000, featureDim: model.kind === 'parakeet' ? 128 : 80 },
    modelConfig: configOf(model, folder),
  }).catch(() => {
    // The engine writes what is wrong with the files to the log, and says nothing useful here.
    throw new ModelError(`${model.name} could not be loaded. Remove it in Settings and download it again.`);
  });
  loaded.set(model.id, created);
  // The next sentence tries a failed load again, unless the model was removed and is already loading anew.
  created.catch(() => {
    if (loaded.get(model.id) === created) loaded.delete(model.id);
  });
  return created;
};

export const sherpaEngine: Engine = {
  detector() {
    const vad = new sherpa.Vad(
      {
        sileroVad: {
          model: VAD.path,
          threshold: 0.5,
          minSilenceDuration: 0.8,
          minSpeechDuration: 0.25,
          windowSize: 512,
        },
      },
      60,
    );
    // Silero can mark the start partway through the first word. Keep the same window
    // as the detector so we can include the preceding half second, even after a long phrase.
    const history: Float32Array[] = [];
    let head = 0;
    let end = 0;
    let consumed = 0;
    return {
      accept(samples) {
        // The detector calls everything in one call speech or silence, so a long stretch goes in a quarter second
        // at a time.
        for (let at = 0; at < samples.length; at += 4000) vad.acceptWaveform(samples.subarray(at, at + 4000));
        history.push(samples);
        end += samples.length;
        while (head + history[0].length <= end - 60 * 16000) head += history.shift()!.length;
      },
      ready: () => !vad.isEmpty(),
      take: () => {
        const { start, samples } = vad.front();
        vad.pop();
        const from = Math.max(head, consumed, start - 8000);
        consumed = start + samples.length;
        if (from >= start) return samples;
        const padded = new Float32Array(consumed - from);
        let at = head;
        for (const chunk of history) {
          if (at >= start) break;
          if (at + chunk.length > from)
            padded.set(chunk.subarray(Math.max(0, from - at), start - at), Math.max(0, at - from));
          at += chunk.length;
        }
        padded.set(samples, start - from);
        return padded;
      },
      flush: () => vad.flush(),
    };
  },
  // Each sentence is decoded on its own, so the take keeps up while the person is still talking.
  async transcribe(model, folder, samples) {
    const recognizer = await recognizerFor(model, folder);
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: 16000, samples });
    await recognizer.decodeAsync(stream);
    return (recognizer.getResult(stream).text ?? '').trim();
  },
};

type Take = {
  id: string;
  model: Model;
  folder: string;
  detector: Detector;
  // How much speech arrived, to stop at `VOICE_MAX_MS`.
  samples: number;
  text: string;
  // Decodes run one after another, so sentences stay in the order they were said.
  queue: Promise<void>;
  over: boolean;
  at: number;
};

export type VoiceOptions = {
  // Where the models are kept, usually `~/.acobot/models`.
  dir: string;
  // The models offered, which tests replace with tiny ones so nothing big is downloaded.
  catalog?: Model[];
  // The picked model, saved with the other settings.
  picked: () => string;
  pick: (id: string) => void;
  engine?: Engine;
  // Tests pass a fake one.
  download?: typeof fetch;
};

export function openVoice({
  dir,
  picked,
  pick,
  engine = sherpaEngine,
  download = fetch,
  catalog = MODELS,
}: VoiceOptions) {
  const takes = new Map<string, Take>();
  const running = new Map<string, Promise<void>>();
  const progress = new Map<string, number>();
  // Why the last download of a model stopped, until it is tried again.
  const failed = new Map<string, string>();

  const folderOf = (model: Model) => join(dir, model.folder);
  const fileOf = (model: Model, name: string) => join(folderOf(model), name);

  // A file counts once it is there with the size Hugging Face gives, and a model once all its files do.
  const complete = (model: Model, file: File) => {
    try {
      return statSync(fileOf(model, file.name)).size === file.bytes;
    } catch {
      return false;
    }
  };
  const installed = (model: Model) => model.files.every((f) => complete(model, f));

  const listing = (): VoiceModels => {
    const ready = catalog.filter(installed).map((m) => m.id);
    const chosen = picked();
    return {
      models: catalog.map(({ id, name, bytes, languages }) => ({ id, name, bytes, languages })),
      installed: ready,
      downloading: Object.fromEntries(progress),
      failed: Object.fromEntries(failed),
      picked: ready.includes(chosen) ? chosen : (ready[0] ?? ''),
    };
  };

  // Writes each file next to its place and renames it when complete, so a model never looks installed half way.
  // A file that one site refuses, or sends at another size, is asked of the next site.
  const start = (model: Model) => {
    if (running.has(model.id) || installed(model)) return;
    progress.set(model.id, 0);
    failed.delete(model.id);
    const total = model.bytes;
    const work = (async () => {
      mkdirSync(folderOf(model), { recursive: true });
      let done = 0;
      for (const file of model.files) {
        // A file left complete by an earlier try is kept.
        if (complete(model, file)) {
          done += file.bytes;
          progress.set(model.id, Math.min(done / total, 0.99));
          continue;
        }
        const part = `${fileOf(model, file.name)}.part`;
        const tries: string[] = [];
        for (const url of file.urls) {
          let got = 0;
          try {
            const res = await download(url);
            if (!res.ok || !res.body) {
              await res.body?.cancel();
              throw new Error(`status ${res.status}`);
            }
            // A full disk or a file that cannot be written rejects the download; it must not end the server.
            const counting = new Transform({
              transform(chunk: Uint8Array, _encoding, next) {
                got += chunk.byteLength;
                progress.set(model.id, Math.min((done + got) / total, 0.99));
                next(null, chunk);
              },
            });
            await pipeline(Readable.fromWeb(res.body as never), counting, createWriteStream(part));
            if (got !== file.bytes) throw new Error(`${got} bytes, not ${file.bytes}`);
            renameSync(part, fileOf(model, file.name));
            break;
          } catch (err) {
            rmSync(part, { force: true });
            tries.push(`${new URL(url).host}: ${(err as Error).message}`);
          }
        }
        if (!complete(model, file)) throw new Error(`Could not download ${file.name} (${tries.join('; ')}).`);
        done += file.bytes;
      }
      // The files are all there, so the model counts as installed from the next listing on.
      progress.delete(model.id);
    })().finally(() => running.delete(model.id));
    running.set(model.id, work);
    // A failure shows in the listing and the server's log: the model is not installed and no longer downloading.
    work.catch((err: Error) => {
      progress.delete(model.id);
      failed.set(model.id, err.message);
      console.error(`Speech model ${model.id} was not downloaded: ${err.message}`);
    });
  };

  const remove = (id: string) => {
    const model = catalog.find((m) => m.id === id);
    if (!model || running.has(id)) return listing();
    rmSync(folderOf(model), { recursive: true, force: true });
    loaded.delete(id);
    return listing();
  };

  const choose = (id: string) => {
    const model = catalog.find((m) => m.id === id);
    if (!model || !installed(model)) return listing();
    pick(id);
    return listing();
  };

  // A take that was dropped without a stop is left behind; it is swept when the next one starts.
  const sweep = () => {
    const now = Date.now();
    for (const [id, take] of takes) if (now - take.at > 2 * 60 * 1000) takes.delete(id);
  };

  const decode = (take: Take) => {
    take.queue = take.queue.then(async () => {
      while (take.detector.ready()) {
        const samples = take.detector.take();
        try {
          const words = await engine.transcribe(take.model, take.folder, samples);
          if (words) take.text = take.text ? `${take.text} ${words}` : words;
        } catch (err) {
          console.error(`Dictation: ${(err as Error).message}`);
          // A sentence that cannot be decoded is dropped; the ones after it still arrive.
          if (err instanceof ModelError) throw err;
        }
      }
    });
  };

  const begin = (): VoiceTake => {
    sweep();
    const models = listing();
    const model = catalog.find((m) => m.id === models.picked);
    if (!model) throw new Error('Download a speech model in Settings first.');
    const folder = folderOf(model);
    const take: Take = {
      id: crypto.randomUUID(),
      model,
      folder,
      detector: engine.detector(model, folder),
      samples: 0,
      text: '',
      queue: Promise.resolve(),
      over: false,
      at: Date.now(),
    };
    takes.set(take.id, take);
    return { id: take.id, text: '' };
  };

  // `samples` are 16 kHz, one channel: the page sends them that way, and the detector needs that rate.
  const feed = async (id: string, samples: Int16Array) => {
    const take = takes.get(id);
    if (!take) throw new Error('That take has ended.');
    if (take.over) return { id, text: take.text, over: true };
    take.at = Date.now();
    const float = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) float[i] = samples[i] / 32768;
    take.detector.accept(float);
    take.samples += float.length;
    decode(take);
    // The words said so far come back with each piece, so the box fills while the person talks.
    await take.queue;
    if (take.samples >= (VOICE_MAX_MS * 16000) / 1000) {
      take.over = true;
      take.detector.flush();
      decode(take);
      await take.queue;
      return { id, text: take.text, over: true };
    }
    return { id, text: take.text };
  };

  const stop = async (id: string) => {
    const take = takes.get(id);
    if (!take) throw new Error('That take has ended.');
    take.detector.flush();
    decode(take);
    try {
      await take.queue;
    } finally {
      takes.delete(id);
    }
    return take.text;
  };

  const cancel = (id: string) => {
    takes.delete(id);
  };

  return {
    models: listing,
    download: (id: string) => {
      const model = catalog.find((m) => m.id === id);
      if (!model) throw new Error('No such speech model.');
      start(model);
      return listing();
    },
    remove,
    pick: choose,
    start: begin,
    feed,
    stop,
    cancel,
  };
}

export type Voice = ReturnType<typeof openVoice>;
