import { describe, expect, test } from 'bun:test';
import { CustomSpeechEngine } from './custom';
import { TranscriptionRouter } from './router';
import { assertPrivacy, isLocalProvider, speechEndpoint } from '../ai/config';

describe('CustomSpeechEngine (OpenAI-compatible transcription)', () => {
  test('transcribes audio with verbose_json and preserves segment timestamps', async () => {
    let seenUrl = '';
    let seenFormat = '';
    let seenModel = '';
    const fetcher: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input);
      const form = init?.body as FormData;
      seenFormat = String(form.get('response_format'));
      seenModel = String(form.get('model'));
      return new Response(JSON.stringify({
        text: 'Hello from local speech server.',
        language: 'en',
        duration: 4.5,
        segments: [{ start: 0, end: 4.5, text: 'Hello from local speech server.' }],
      }), { status: 200 });
    }) as typeof fetch;

    const engine = new CustomSpeechEngine('http://127.0.0.1:8000/v1', '', fetcher);
    const result = await engine.transcribeBuffer(Buffer.from('fake-wav'), 'audio/wav', { model: 'whisper-large-v3' });
    expect(result.success).toBe(true);
    expect(seenUrl).toBe('http://127.0.0.1:8000/v1/audio/transcriptions');
    expect(seenFormat).toBe('verbose_json');
    expect(seenModel).toBe('whisper-large-v3');
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].end).toBe(4.5);
  });

  test('requests diarized_json when speaker labels are enabled and retains speakers', async () => {
    let seenFormat = '';
    const fetcher: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenFormat = String((init?.body as FormData).get('response_format'));
      return new Response(JSON.stringify({
        text: 'Hi there. Welcome.',
        segments: [
          { start: 0, end: 1.5, text: 'Hi there.', speaker: 'SPEAKER_00' },
          { start: 1.5, end: 3.0, text: 'Welcome.', speaker: 'SPEAKER_01' },
        ],
      }), { status: 200 });
    }) as typeof fetch;

    const engine = new CustomSpeechEngine('http://127.0.0.1:8000/v1', 'secret', fetcher);
    const result = await engine.transcribeBuffer(Buffer.from('fake-wav'), 'audio/wav', { model: 'gpt-4o-transcribe-diarize', diarize: true });
    expect(seenFormat).toBe('diarized_json');
    expect(result.success).toBe(true);
    expect(result.speakerCount).toBe(2);
    expect(result.segments[0].speaker).toBe(0);
    expect(result.segments[1].speaker).toBe(1);
  });

  test('keeps a name the server resolved and numbers only generic labels', async () => {
    let seenTimeout: unknown = 'unset';
    const fetcher: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenTimeout = (init as { timeout?: unknown }).timeout;
      return new Response(JSON.stringify({
        segments: [
          { start: 0, end: 1, text: 'Guten Tag.', speaker: 'Toni Henkel' },
          { start: 1, end: 2, text: 'Hallo.', speaker: 'Sprecher 1' },
          { start: 2, end: 3, text: 'Ja.', speaker: 'SPEAKER_02' },
          { start: 3, end: 4, text: 'Gut.', speaker: 'Toni Henkel' },
        ],
      }), { status: 200 });
    }) as typeof fetch;

    const engine = new CustomSpeechEngine('http://127.0.0.1:18114/v1', '', fetcher);
    const result = await engine.transcribeBuffer(Buffer.from('fake-wav'), 'audio/wav', { model: 'large-v3-sprecher', diarize: true });
    expect(result.success).toBe(true);
    expect(result.speakerCount).toBe(3);
    expect(result.segments.map(s => s.speaker)).toEqual(['Toni Henkel', 'Sprecher 1', 2, 'Toni Henkel']);
    expect(seenTimeout).toBe(false);
  });

  test('returns an explicit error when diarize is enabled but model omits speaker labels', async () => {
    const fetcher = (async () => new Response(JSON.stringify({
      text: 'No speakers here.',
      segments: [{ start: 0, end: 2.0, text: 'No speakers here.' }],
    }), { status: 200 })) as unknown as typeof fetch;

    const engine = new CustomSpeechEngine('http://127.0.0.1:8000/v1', '', fetcher);
    const result = await engine.transcribeBuffer(Buffer.from('fake-wav'), 'audio/wav', { model: 'whisper-1', diarize: true });
    expect(result.success).toBe(false);
    expect(result.error).toContain('speaker labels');
  });

  test('router enforces local-only privacy mode for remote custom endpoints while allowing loopback', async () => {
    const remoteRouter = new TranscriptionRouter(
      { primary: 'custom', localOnly: true },
      { customBaseUrl: 'https://api.example.com/v1' },
    );
    const blocked = await remoteRouter.transcribeBuffer(Buffer.from('wav'), 'audio/wav', { model: 'whisper-1' });
    expect(blocked.success).toBe(false);
    expect(blocked.error).toContain('Local-only');
  });

  test('a separate speech endpoint gets the audio, no shared key, and its own locality', () => {
    const shared = { customBaseUrl: 'https://gateway.example/v1', customSpeechBaseUrl: '' };
    const split = { customBaseUrl: 'https://gateway.example/v1', customSpeechBaseUrl: 'http://127.0.0.1:18114/v1' };
    expect(speechEndpoint(shared, 'secret')).toEqual({ customBaseUrl: 'https://gateway.example/v1', customApiKey: 'secret' });
    expect(speechEndpoint(split, 'secret')).toEqual({ customBaseUrl: 'http://127.0.0.1:18114/v1' });
    expect(isLocalProvider(split, 'custom')).toBe(false);
    expect(isLocalProvider(split, 'custom', 'speech')).toBe(true);
    expect(isLocalProvider(shared, 'custom', 'speech')).toBe(false);
    expect(() => assertPrivacy({ privacyMode: 'local-only', ...split }, 'custom', 'speech')).not.toThrow();
    expect(() => assertPrivacy({ privacyMode: 'local-only', ...split }, 'custom')).toThrow();
  });
});
