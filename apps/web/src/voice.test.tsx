// Voice input in the page: the shape the server takes, and the box while it records.
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vite-plus/test';
import { fitWave, Recording } from './ui';
import { audioPieces, finishCapture, meterLevel, resample, toInt16 } from './voice';

test('stop waits for queued microphone samples before sending the final short piece', async () => {
  const { port1, port2 } = new MessageChannel();
  const sent: Int16Array[] = [];
  const pieces = audioPieces(16000, (piece) => sent.push(piece));
  port1.onmessage = ({ data }) => {
    if (data) pieces.push(data);
  };
  port2.onmessage = () => {
    port2.postMessage(new Float32Array(128).fill(0.5));
    port2.postMessage(null);
  };
  try {
    port2.postMessage(new Float32Array(3968));
    await finishCapture(port1);
    pieces.drain(true);
    expect(sent.map((piece) => piece.length)).toEqual([4000, 96]);
    expect(sent[1][95]).toBe(16383);
  } finally {
    port1.close();
    port2.close();
  }
});

test('phone audio captured during startup and the final short block keep their timing', () => {
  const sent: Int16Array[] = [];
  const pieces = audioPieces(48000, (piece) => sent.push(piece));
  const sound = Float32Array.from({ length: 48000 + 96 }, (_, i) => Math.sin(i / 10));
  for (let i = 0; i < sound.length; i += 128) {
    pieces.push(sound.subarray(i, i + 128));
    if (i > 16000) pieces.drain();
  }
  pieces.drain(true);
  expect(sent.map((piece) => piece.length)).toEqual([4000, 4000, 4000, 4000, 32]);
  expect(Int16Array.from(sent.flatMap((piece) => [...piece]))).toEqual(toInt16(resample(sound, 48000, 16000)));
});

test('the meter responds to quiet speech, louder speech and silence', () => {
  expect(meterLevel(new Float32Array(128))).toBe(0);
  const quiet = meterLevel(new Float32Array([0.01, -0.01]));
  expect(quiet).toBeGreaterThan(0);
  expect(meterLevel(new Float32Array([0.1, -0.1]))).toBeGreaterThan(quiet);
  expect(meterLevel(new Float32Array([1, -1]))).toBe(1);
});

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
  const html = renderToStaticMarkup(
    <Recording seconds={65} text="one two" peak={{ current: 0 }} onCancel={() => {}} onStop={() => {}} />,
  );
  expect(html).toContain('aria-label="Cancel dictation"');
  expect(html).toContain('aria-label="Stop dictation"');
  expect(html).toContain('one two');
  expect(html).toContain('1:05');
});

test('the waves fill the width they get, keeping the newest level on the right', () => {
  // 2px bars with 2px gaps: a wide desktop box holds hundreds, a phone box a few dozen.
  const wide = fitWave([0.1, 0.2, 0.3], 1200);
  expect(wide).toHaveLength(300);
  expect(wide.slice(-3)).toEqual([0.1, 0.2, 0.3]);
  expect(wide[0]).toBe(0);
  expect(fitWave([0.1, 0.2, 0.3], 250)).toHaveLength(63);
  // Getting narrower drops the oldest levels, never the newest.
  expect(fitWave([0.1, 0.2, 0.3, 0.4], 10)).toEqual([0.2, 0.3, 0.4]);
  // A hidden box (no width) has no bars.
  expect(fitWave([0.1, 0.2], 0)).toEqual([]);
});

test('stop gives feedback and prevents a second tap while dictation finishes', () => {
  const html = renderToStaticMarkup(
    <Recording finishing seconds={2} text="" peak={{ current: 0 }} onCancel={() => {}} onStop={() => {}} />,
  );
  expect(html).toMatch(/<button[^>]*aria-label="Finishing dictation"[^>]*disabled/);
  expect(html).toContain('animate-spin');
});
