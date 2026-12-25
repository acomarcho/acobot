// Voice input in the page: it captures speech at 16 kHz, sends it to the server in small pieces, and gets back what
// has been said so far. Nothing is sent to any other place.
import { VOICE_PATH, type VoiceTake } from '@acobot/shared';
import { useEffect, useRef, useState } from 'react';
import { request } from './store';

// off: not recording. asking: waiting for the microphone. recording: sending speech. finishing: waiting for the last
// words after a stop.
export type VoiceState = 'off' | 'asking' | 'recording' | 'finishing';

export const RATE = 16000;
// How much sound goes with one request. Small enough to arrive while the person talks, big enough to send cheaply.
const PIECE = 4000;

// Map the block's average power to a visible range, including quiet phone mics.
export function meterLevel(samples: Float32Array) {
  let power = 0;
  for (const sample of samples) power += sample * sample;
  const db = 10 * Math.log10(power / samples.length);
  return Math.max(0, Math.min(1, (db + 60) / 50));
}

// Sound between -1 and 1 as 16 bit samples, the shape the server takes, cut off where it goes past the top.
export function toInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = Math.max(-1, Math.min(1, samples[i])) * 32767;
  return out;
}

// The same sound at another rate, each sample a little on from the one before it. A browser can hand out 48 kHz even
// when 16 kHz is asked for, and the server only takes 16 kHz.
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const out = new Float32Array(Math.floor((samples.length * to) / from));
  const step = from / to;
  for (let i = 0; i < out.length; i++) {
    const at = i * step;
    const left = Math.floor(at);
    const right = Math.min(left + 1, samples.length - 1);
    out[i] = samples[left] + (samples[right] - samples[left]) * (at - left);
  }
  return out;
}

// Convert whole quarter seconds, not individual worklet blocks: 128 samples at
// 48 kHz are 42 and two thirds at 16 kHz. Keep completed pieces until the take opens.
export function audioPieces(rate: number, send: (piece: Int16Array) => void) {
  const buffer = new Float32Array(Math.round((PIECE * rate) / RATE));
  const pending: Int16Array[] = [];
  let used = 0;
  return {
    push(block: Float32Array) {
      for (let at = 0; at < block.length;) {
        const n = Math.min(buffer.length - used, block.length - at);
        buffer.set(block.subarray(at, at + n), used);
        used += n;
        at += n;
        if (used === buffer.length) {
          pending.push(toInt16(resample(buffer, rate, RATE)));
          used = 0;
        }
      }
    },
    drain(final = false) {
      for (const piece of pending) send(piece);
      pending.length = 0;
      if (final && used) {
        send(toInt16(resample(buffer.subarray(0, used), rate, RATE)));
        used = 0;
      }
    },
  };
}

// The page's own microphone has no worklet in it, so this small one sends every block of sound as it is heard.
const CAPTURE = `
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    // Allow 150 ms for sound still in the phone's microphone pipeline.
    this.until = Infinity;
    this.port.onmessage = () => { this.until = currentTime + 0.15; };
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) this.port.postMessage(channel.slice(0));
    if (currentTime >= this.until) {
      this.port.postMessage(null);
      return false;
    }
    return true;
  }
}
registerProcessor('capture', Capture);
`;

// The end marker arrives on the same port, after every queued audio block.
export function finishCapture(port: MessagePort) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      port.removeEventListener('message', onBlock);
      resolve();
    };
    const onBlock = (event: MessageEvent) => {
      if (event.data === null) done();
    };
    // A suspended audio context may never run another block.
    const timer = setTimeout(done, 750);
    port.addEventListener('message', onBlock);
    port.postMessage('stop');
  });
}

const microphone = async (): Promise<string> => {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia)
    return 'The microphone needs a secure page. Open acobot through Tailscale or on this computer.';
  return '';
};

// Why the microphone failed, in words the person can act on.
const why = (err: unknown) => {
  if ((err as Error).name === 'NotAllowedError') return 'The microphone is blocked. Allow it for acobot and try again.';
  if ((err as Error).name === 'NotFoundError') return 'No microphone was found.';
  return (err as Error).message || 'The microphone could not start.';
};

// `onWords` gets what a take heard, however it ended: stopped, at the limit, or cut off by a failed request.
export function useVoice(onWords: (words: string) => void) {
  const [state, setState] = useState<VoiceState>('off');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [seconds, setSeconds] = useState(0);
  const peak = useRef(0);
  const take = useRef<string | null>(null);
  const stopping = useRef(false);
  // The words the server sent back last, kept in case it cannot be asked again.
  const words = useRef('');
  // The chat was left, maybe while the browser was still asking for the microphone.
  const gone = useRef(false);
  const context = useRef<AudioContext | null>(null);
  const media = useRef<MediaStream | null>(null);
  const node = useRef<AudioWorkletNode | null>(null);
  const audio = useRef<ReturnType<typeof audioPieces> | null>(null);
  // Pieces of the current take that no request has taken yet.
  const waiting = useRef<Int16Array[]>([]);
  // Requests go one after another; each answer has the words said so far.
  const queue = useRef<Promise<void>>(Promise.resolve());
  const clock = useRef<ReturnType<typeof setInterval> | null>(null);

  const release = () => {
    node.current?.port.close();
    node.current?.disconnect();
    media.current?.getTracks().forEach((track) => track.stop());
    void context.current?.close();
    node.current = null;
    media.current = null;
    context.current = null;
    audio.current = null;
    peak.current = 0;
    if (clock.current) clearInterval(clock.current);
    clock.current = null;
  };

  const fail = (message: string) => {
    release();
    take.current = null;
    setError(message);
    setState('off');
  };

  const stop = async () => {
    const id = take.current;
    const worklet = node.current;
    if (!id || !worklet || stopping.current) return;
    stopping.current = true;
    setState('finishing');
    await finishCapture(worklet.port);
    if (take.current !== id || node.current !== worklet) return;
    // What is left over is less than one piece, so it would never be sent on its own.
    audio.current?.drain(true);
    release();
    await queue.current;
    if (take.current !== id) return;
    let last = words.current;
    let problem = '';
    try {
      last = (await request<{ text: string }>(`${VOICE_PATH}/${id}/stop`, {})).text;
    } catch (err) {
      problem = (err as Error).message;
    }
    // Cancelled while the last words were on their way.
    if (take.current !== id) return;
    take.current = null;
    if (problem) setError(problem);
    setState('off');
    if (last) onWords(last);
  };

  const send = (samples: Int16Array) => {
    const id = take.current;
    if (!id) return;
    waiting.current.push(samples);
    queue.current = queue.current
      .then(async () => {
        // The take is checked before anything is taken: after a cancel, what waits belongs to the next take.
        if (take.current !== id || !waiting.current.length) return;
        // All that was heard during the last request goes in this one, so a slow link does not fall behind.
        const body = new Blob(waiting.current.splice(0) as BlobPart[]);
        const res = await fetch(`${VOICE_PATH}/${id}`, { method: 'POST', body });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        // A take that was cancelled or stopped meanwhile does not show what came back for it.
        if (take.current !== id) return;
        words.current = data.text;
        setText(data.text);
        // A take that reached its limit is finished here, as if the person had stopped it.
        if (data.over) void stop();
      })
      .catch((err: Error) => {
        if (take.current !== id) return;
        // The take ends here, with the words heard until now.
        setError(err.message);
        void stop();
      });
  };

  const cancel = () => {
    const id = take.current;
    if (!id) return;
    take.current = null;
    release();
    setState('off');
    void request(`${VOICE_PATH}/${id}/cancel`, {}).catch(() => {});
  };

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      // A take that is already finishing lets go of the microphone itself, and still puts its words in the draft.
      if (stopping.current) return;
      cancel();
      release();
    };
  }, []);

  const start = async () => {
    if (state !== 'off') return;
    stopping.current = false;
    words.current = '';
    waiting.current = [];
    setError('');
    setText('');
    setSeconds(0);
    const blocked = await microphone();
    if (blocked) return fail(blocked);
    setState('asking');
    try {
      media.current = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (gone.current) return release();
      const ctx = new AudioContext({ sampleRate: RATE });
      context.current = ctx;
      const url = URL.createObjectURL(new Blob([CAPTURE], { type: 'text/javascript' }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      if (gone.current) return;
      const source = ctx.createMediaStreamSource(media.current);
      const worklet = new AudioWorkletNode(ctx, 'capture');
      node.current = worklet;
      const pieces = audioPieces(ctx.sampleRate, send);
      audio.current = pieces;
      source.connect(worklet);
      worklet.port.onmessage = (event: MessageEvent<Float32Array | null>) => {
        if (audio.current !== pieces || !event.data) return;
        peak.current = Math.max(peak.current, meterLevel(event.data));
        pieces.push(event.data);
        if (take.current) pieces.drain();
      };
      take.current = (await request<VoiceTake>(VOICE_PATH, {})).id;
      if (gone.current) return cancel();
      pieces.drain();
      const began = Date.now();
      clock.current = setInterval(() => setSeconds(Math.round((Date.now() - began) / 1000)), 200);
      setState('recording');
    } catch (err) {
      fail(why(err));
    }
  };

  return { state, text, error, seconds, peak, start, stop, cancel };
}
