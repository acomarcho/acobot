// Voice input: speech models that are downloaded once, and takes that turn speech into words. The models run in this
// process, on this computer, so nothing said leaves it.
import type { SpeechModel, VoiceModels, VoiceTake } from '@acobot/shared';
import { VOICE_MAX_MS } from '@acobot/shared';
import { createWriteStream, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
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

type File = { name: string; bytes: number; url: string };
// A model and the files it is made of. `bytes` is their size together, copied from Hugging Face.
export type Model = SpeechModel & { kind: 'parakeet' | 'sense-voice' | 'whisper'; folder: string; files: File[] };

const HF = 'https://huggingface.co';
// Silero finds where speech starts and stops. It is small and does not hear words, so every model gets a copy.
const VAD = {
  name: 'silero_vad.onnx',
  bytes: 643854,
  url: `${HF}/k2-fsa/sherpa-onnx/resolve/main/asr-models/silero_vad.onnx`,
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
      ['encoder.int8.onnx', 652282294],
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

const MODELS: Model[] = CATALOG.map(({ files, repo, ...model }) => {
  const all = files.map(([name, bytes]) => ({ name, bytes, url: `${HF}/${repo}/resolve/main/${name}` }));
  return { ...model, files: [...all, VAD], bytes: all.reduce((n, f) => n + f.bytes, 0) };
});

// The words a model's files say, by kind.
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
const loaded = new Map<string, InstanceType<typeof sherpa.OfflineRecognizer>>();
const recognizerFor = (model: Model, folder: string) => {
  const cached = loaded.get(model.id);
  if (cached) return cached;
  for (const id of loaded.keys()) loaded.delete(id);
  const created = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: configOf(model, folder),
  });
  loaded.set(model.id, created);
  return created;
};

export const sherpaEngine: Engine = {
  detector(model, folder) {
    const vad = new sherpa.Vad(
      {
        sileroVad: {
          model: join(folder, VAD.name),
          threshold: 0.5,
          minSilenceDuration: 0.4,
          minSpeechDuration: 0.25,
          windowSize: 512,
        },
      },
      60,
    );
    return {
      accept: (samples) => vad.acceptWaveform(samples),
      ready: () => !vad.isEmpty(),
      take: () => {
        const segment = vad.front();
        vad.pop();
        return segment.samples;
      },
      flush: () => vad.flush(),
    };
  },
  // Each sentence is decoded on its own, so the take keeps up while the person is still talking.
  async transcribe(model, folder, samples) {
    const recognizer = recognizerFor(model, folder);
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
  // Tests pass a fake one; the next download in the app is not.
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

  const folderOf = (model: Model) => join(dir, model.folder);
  const fileOf = (model: Model, name: string) => join(folderOf(model), name);

  // A model counts once every one of its files is there with the size Hugging Face gives.
  const installed = (model: Model) =>
    model.files.every((f) => {
      try {
        return statSync(fileOf(model, f.name)).size === f.bytes;
      } catch {
        return false;
      }
    });

  const listing = (): VoiceModels => {
    const ready = catalog.filter(installed).map((m) => m.id);
    const chosen = picked();
    return {
      models: catalog.map(({ id, name, bytes, languages }) => ({ id, name, bytes, languages })),
      installed: ready,
      downloading: Object.fromEntries(progress),
      picked: ready.includes(chosen) ? chosen : (ready[0] ?? ''),
    };
  };

  // Writes each file next to its place and renames it when complete, so a model never looks installed half way.
  const start = (model: Model) => {
    if (running.has(model.id) || installed(model)) return;
    progress.set(model.id, 0);
    const total = model.bytes;
    const work = (async () => {
      mkdirSync(folderOf(model), { recursive: true });
      let done = 0;
      for (const file of model.files) {
        const part = `${fileOf(model, file.name)}.part`;
        const res = await download(file.url);
        if (!res.ok || !res.body) throw new Error(`Could not download ${file.name} (${res.status}).`);
        // A full disk or a file that cannot be written rejects the download; it must not end the server.
        const counting = new Transform({
          transform(chunk: Uint8Array, _encoding, next) {
            done += chunk.byteLength;
            progress.set(model.id, Math.min(done / total, 0.99));
            next(null, chunk);
          },
        });
        await pipeline(Readable.fromWeb(res.body as never), counting, createWriteStream(part));
        renameSync(part, fileOf(model, file.name));
      }
      // The files are all there, so the model counts as installed from the next listing on.
      progress.delete(model.id);
    })().finally(() => running.delete(model.id));
    running.set(model.id, work);
    // A failure is read from the listing: the model is not installed and no longer downloading.
    work.catch(() => progress.delete(model.id));
  };

  const remove = (id: string) => {
    const model = catalog.find((m) => m.id === id);
    if (!model || running.has(id)) return listing();
    rmSync(folderOf(model), { recursive: true, force: true });
    for (const key of loaded.keys()) if (key === id) loaded.delete(key);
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
        } catch {
          // A sentence that cannot be decoded is dropped; the ones after it still arrive.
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
    await take.queue;
    takes.delete(id);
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
