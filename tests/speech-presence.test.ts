import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PcmRecording } from '../src/audio.ts';
import { hasSpeech } from '../server/speech-presence.ts';
import { selectableTranscriber } from '../server/stt.ts';
import { STT_PROVIDERS, type STTProvider } from '../src/stt-providers.ts';

function noise(kind: string, seconds = 5): Buffer {
  let seed = 213;
  const pcm = new Int16Array(16000 * seconds);
  for (let i = 0; i < pcm.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    pcm[i] = kind === 'white' ? (seed / 4294967296 * 2 - 1) * 1000 :
      kind === 'hum' ? Math.sin(i * 2 * Math.PI * 60 / 16000) * 1000 :
      kind === 'tone' ? Math.sin(i * 2 * Math.PI * 440 / 16000) * 3000 :
      kind === 'click' ? (i % 16000 < 20 ? 12000 : 0) : kind === 'dc' ? 1000 : 0;
  }
  const recording = new PcmRecording(); recording.append(new Uint8Array(pcm.buffer));
  return Buffer.from(recording.toWav());
}
for (const kind of ['zero', 'white', 'hum', 'tone', 'click', 'dc']) test(`real offline detector rejects ${kind} without selecting a provider`, async () => {
  const wav = noise(kind), original = Buffer.from(wav);
  const fail = async () => assert.fail('No-speech recording reached provider selection or transcription');
  const run = selectableTranscriber({ selection: fail, whisper: fail, soniox: fail });
  assert.equal(await run(wav), '');
  assert.deepEqual(wav, original);
});

test('each provider is gated before credentials or audio delivery', async () => {
  for (const provider of Object.keys(STT_PROVIDERS) as STTProvider[]) {
    let detected = false, calls = 0;
    const wav = noise('white');
    const transcribe = async (received: Buffer) => { assert.equal(received, wav); calls++; return 'Speech'; };
    const run = selectableTranscriber({ selection: async () => provider, speech: async () => detected,
      whisper: transcribe, soniox: transcribe, providers: Object.fromEntries(Object.keys(STT_PROVIDERS).map(p => [p, transcribe])) });
    assert.equal(await run(wav), ''); assert.equal(calls, 0);
    detected = true;
    assert.equal(await run(wav), 'Speech'); assert.equal(calls, 1);
  }
});

test('detector failure/cancellation never falls through, and the next recording can retry', async () => {
  let attempts = 0;
  const fail = async () => assert.fail('Must not reach STT');
  const run = selectableTranscriber({ selection: fail, whisper: fail, soniox: fail,
    speech: async () => { if (!attempts++) throw new Error('Private vendor detail'); return false; } });
  await assert.rejects(run(noise('white')), { message: 'STT_UNAVAILABLE' });
  assert.equal(await run(noise('white')), '');
  const controller = new AbortController();
  const cancelled = selectableTranscriber({ selection: fail, whisper: fail, soniox: fail,
    speech: async () => { controller.abort(); return true; } });
  await assert.rejects(cancelled(noise('white'), controller.signal), { message: 'STT_CANCELLED' });
  const active = new AbortController();
  const pending = hasSpeech(noise('white', 30), active.signal);
  active.abort(); await assert.rejects(pending, /cancelled/);
});

const base = new URL('./fixtures/speech/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.json', base), 'utf8')) as Array<{
  file: string; locale: string; kind: string;
}>;
async function checkSpeechAtAllVolumes(original: Buffer, file: string) {
  for (const gain of [1, 0.1, 0.01]) {
    const wav = Buffer.from(original);
    for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(Math.round(wav.readInt16LE(i) * gain), i);
    const before = Buffer.from(wav);
    const transcribe = selectableTranscriber({
      selection: async () => 'soniox',
      soniox: async received => {
        assert.deepEqual(received, before, 'The selected provider must receive the original recording');
        return 'Received';
      },
      whisper: async () => assert.fail('Unexpected provider'),
    });
    assert.equal(await transcribe(wav), 'Received', `${file}, gain=${gain}`);
    assert.deepEqual(wav, before, 'Detection must not change the recording sent to STT');
  }
}
for (const sample of manifest) {
  test(`real detector preserves ${sample.file} at original and low volume`, async () => {
    await checkSpeechAtAllVolumes(await readFile(new URL(sample.file, base)), sample.file);
  });
}
for (const file of ['it-short-second.wav', 'es-short-second.wav']) {
  test(`real detector preserves ${file} after a brief pause`, async () => {
    const original = await readFile(new URL(file, base));
    const recording = new PcmRecording();
    recording.append(new Uint8Array(16000 * 2 / 4)); // Start speaking 250 ms after recording begins.
    recording.append(original.subarray(44));
    await checkSpeechAtAllVolumes(Buffer.from(recording.toWav()), file);
  });
}

test('brief non-speech bursts at recording onset never reach provider selection', async () => {
  const unexpected = async () => assert.fail('Non-speech reached provider selection or transcription');
  const transcribe = selectableTranscriber({ selection: unexpected, whisper: unexpected, soniox: unexpected });
  for (const kind of ['tone', 'hum', 'click', 'white', 'dc']) {
    // Match the shape of a short reply: sound starts immediately, followed by quiet.
    const recording = new PcmRecording();
    recording.append(noise(kind, 0.25).subarray(44));
    recording.append(new Uint8Array(16000)); // 0.5 s at 16 kHz, 16-bit mono.
    assert.equal(await transcribe(Buffer.from(recording.toWav())), '', kind);
  }
});

test('a two-note notification sound at recording onset stays out of transcription', async () => {
  for (const gain of [1, 0.1, 0.01]) {
    const pcm = new Int16Array(16000);
    const noteSamples = 2800;
    for (const [index, hz] of [660, 880].entries()) {
      for (let i = 0; i < noteSamples; i++) {
        const t = i / 16000;
        pcm[index * noteSamples + i] = Math.round(7000 * gain * Math.exp(-17 * t) * Math.sin(2 * Math.PI * hz * t));
      }
    }
    const recording = new PcmRecording();
    recording.append(new Uint8Array(pcm.buffer));
    assert.equal(await hasSpeech(Buffer.from(recording.toWav())), false, `notification sound, gain=${gain}`);
  }
});

function toneAtOnset(duration: number, clipLength: number, sample: (seconds: number) => number): Buffer {
  const pcm = new Int16Array(16000 * clipLength);
  for (let i = 0; i < duration * 16000; i++) pcm[i] = Math.round(sample(i / 16000));
  const recording = new PcmRecording();
  recording.append(new Uint8Array(pcm.buffer));
  return Buffer.from(recording.toWav());
}
for (const hz of [220, 440]) test(`a rising ${hz} Hz tone at recording onset is rejected`, async () => {
  const duration = 0.55;
  const wav = toneAtOnset(duration, 1, t => {
    const envelope = Math.min(1, t / 0.01, (duration - t) / 0.01);
    return 5000 * envelope * Math.sin(2 * Math.PI * hz * t * (1 + 0.5 * t));
  });
  assert.equal(await hasSpeech(wav), false);
});

test('a descending tone with harmonics at recording onset is rejected', async () => {
  const duration = 0.32;
  for (const gain of [0.1, 0.01]) {
    let phase = 0;
    const wav = toneAtOnset(duration, 0.75, t => {
      const hz = 220 * 2 ** (-0.2 * t / duration);
      phase += 2 * Math.PI * hz / 16000;
      return 6000 * gain * (0.7 * Math.sin(phase) + 0.21 * Math.sin(2 * phase) + 0.09 * Math.sin(3 * phase));
    });
    assert.equal(await hasSpeech(wav), false, `descending tone, gain=${gain}`);
  }
});

test('noise remains rejected across duration and level, including 30-second holds', async () => {
  for (const kind of ['zero', 'white', 'hum', 'tone', 'click', 'dc']) {
    for (const seconds of [0.1, 0.5, 30]) {
      const wav = noise(kind, seconds);
      for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(Math.round(wav.readInt16LE(i) * 0.01), i);
      assert.equal(await hasSpeech(wav), false, `${kind}, ${seconds}s at 1% amplitude`);
    }
  }
});

test('speech surrounded by silence and modest background noise survives without waveform changes', async () => {
  for (const sample of manifest.filter(s => s.kind === 'sentence')) {
    const original = await readFile(new URL(sample.file, base));
    const recording = new PcmRecording();
    recording.append(new Uint8Array(16000 * 2 * 10));
    const pcm = Buffer.from(original.subarray(44));
    let seed = 213;
    for (let i = 0; i < pcm.length; i += 2) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pcm.writeInt16LE(Math.round(pcm.readInt16LE(i) * 0.1 + (seed / 4294967296 * 2 - 1) * 20), i);
    }
    recording.append(pcm); recording.append(new Uint8Array(16000 * 2 * 10));
    assert.equal(await hasSpeech(Buffer.from(recording.toWav())), true, sample.locale);
  }
});
