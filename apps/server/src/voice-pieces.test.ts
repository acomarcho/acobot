// A slow link brings many pieces of speech at once; the real detector still gets them a quarter second at a time.
import sherpa from 'sherpa-onnx-node';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';
import { MODELS, sherpaEngine } from './voice.ts';

test('a long stretch of sound reaches the detector in short pieces, in order', () => {
  const accept = vi.spyOn(sherpa.Vad.prototype, 'acceptWaveform');
  onTestFinished(() => accept.mockRestore());
  const sound = Float32Array.from({ length: 9000 }, (_, i) => i / 9000);
  sherpaEngine.detector(MODELS[0], '').accept(sound);
  expect(accept.mock.calls.map(([piece]) => piece)).toEqual([
    sound.slice(0, 4000),
    sound.slice(4000, 8000),
    sound.slice(8000),
  ]);
});
