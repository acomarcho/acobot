// Voice input in the page: the shape the server takes, and the box while it records.
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vite-plus/test';
import { Recording } from './ui';
import { resample, toInt16 } from './voice';

test('a sound louder than the top is cut off at the top, not wrapped around to the bottom', () => {
  const samples = toInt16(new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2]));
  expect([...samples]).toEqual([0, 16383, -16383, 32767, -32767, 32767, -32767]);
});

test('a sound at another rate keeps its length in time', () => {
  // A ramp from 0 to almost 1 over 10 ms.
  const ramp = Float32Array.from({ length: 480 }, (_, i) => i / 480);
  const quiet = resample(ramp, 48000, 16000);
  expect(quiet.length).toBe(160);
  expect(quiet[0]).toBeCloseTo(0, 4);
  expect(quiet[80]).toBeCloseTo(0.5, 2);
  expect(quiet[159]).toBeCloseTo(0.995, 2);
  // Below the rate the server takes nothing changes.
  expect(resample(ramp, 16000, 16000)).toBe(ramp);
});

test('the box while it records shows cancel, the words so far, how long, and stop', () => {
  const html = renderToStaticMarkup(<Recording seconds={65} text="one two" onCancel={() => {}} onStop={() => {}} />);
  expect(html).toContain('aria-label="Cancel dictation"');
  expect(html).toContain('aria-label="Stop dictation"');
  expect(html).toContain('one two');
  expect(html).toContain('1:05');
});
