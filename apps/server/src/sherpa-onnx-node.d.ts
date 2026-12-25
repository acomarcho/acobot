// The parts of sherpa-onnx-node this app uses, typed by hand: the package ships no declarations of its own.
declare module 'sherpa-onnx-node' {
  export type OfflineStream = {
    acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void;
  };
  export type SpeechSegment = { start: number; samples: Float32Array };
  export class OfflineRecognizer {
    constructor(config: unknown);
    static createAsync(config: unknown): Promise<OfflineRecognizer>;
    createStream(): OfflineStream;
    decodeAsync(stream: OfflineStream): Promise<void>;
    getResult(stream: OfflineStream): { text: string };
  }
  export class Vad {
    constructor(config: unknown, bufferSizeInSeconds?: number);
    acceptWaveform(samples: Float32Array): void;
    isEmpty(): boolean;
    front(): SpeechSegment;
    pop(): void;
    flush(): void;
  }
  const sherpa: { OfflineRecognizer: typeof OfflineRecognizer; Vad: typeof Vad };
  export default sherpa;
}
