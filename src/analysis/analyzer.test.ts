import { afterAll, beforeAll, expect, test } from 'bun:test';

const { sqlite } = await import('../db/client');
const { initializeDatabase } = await import('../db/setup');
const { RecordingAnalyzer } = await import('./analyzer');

const recordingId = crypto.randomUUID();
let previousConfig: string | null = null, previousKey: string | null = null;
const setting = (key: string) => (sqlite.query('SELECT value FROM user_settings WHERE key=?').get(key) as { value: string } | null)?.value ?? null;
const put = (key: string, value: string | null) => value === null ? sqlite.query('DELETE FROM user_settings WHERE key=?').run(key)
  : sqlite.query('INSERT INTO user_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
beforeAll(() => {
  initializeDatabase();
  previousConfig = setting('aiConfig'); previousKey = setting('openaiApiKey');
  put('aiConfig', JSON.stringify({ analysisProvider: 'openai' })); put('openaiApiKey', 'synthetic-key');
  sqlite.query("INSERT INTO recordings(id,file_path,original_filename,recording_type,status) VALUES(?,?,?,'meeting','complete')").run(recordingId, '/missing.wav', 'Standup.wav');
  sqlite.query('INSERT INTO transcripts(id,recording_id,full_text) VALUES(?,?,?)').run(crypto.randomUUID(), recordingId, 'Alice will send the report.');
});
afterAll(() => {
  sqlite.query('DELETE FROM recordings WHERE id=?').run(recordingId);
  put('aiConfig', previousConfig); put('openaiApiKey', previousKey);
});

test('summaries record provider, model, reported usage and timing, and return them for cached results (AI-09)', async () => {
  const analyzer = new RecordingAnalyzer((async () => Response.json({ model: 'gpt-4.1-mini-2025', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: { overview: 'Report due.', keyPoints: ['Alice sends report'] }, extractedTasks: [{ title: 'Send report', context: 'Alice will send the report.' }] }) } }], usage: { prompt_tokens: 40, completion_tokens: 20 } })) as unknown as typeof fetch);
  const result = await analyzer.analyze(recordingId, true);
  expect(result.provenance).toMatchObject({ provider: 'openai', model: 'gpt-4.1-mini-2025', usage: { prompt_tokens: 40, completion_tokens: 20 }, fallbackFrom: [] });
  expect(result.provenance!.completedAt).toBeString();
  const stored = sqlite.query('SELECT provenance FROM analyses WHERE recording_id=?').get(recordingId) as { provenance: string };
  expect(JSON.parse(stored.provenance).provider).toBe('openai');
  expect((await analyzer.analyze(recordingId)).provenance).toEqual(result.provenance!);
});

const analyzerReturning = (analysis: unknown) => new RecordingAnalyzer((async () => Response.json({ model: 'gpt-4.1-mini-2025', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(analysis) } }], usage: { prompt_tokens: 40, completion_tokens: 20 } })) as unknown as typeof fetch);

test('a task whose evidence is not verbatim is dropped, the summary and verified tasks are saved, and the count is reported', async () => {
  const analyzer = analyzerReturning({ summary: { overview: 'Report due.', keyPoints: ['Alice sends report'] }, extractedTasks: [
    { title: 'Send report', context: 'Alice will send the report.' },
    { title: 'Send report soon', context: 'Alice sends the report.' },
  ] });
  const result = await analyzer.analyze(recordingId, true);
  expect(result.summary.overview).toBe('Report due.');
  expect(result.extractedTasks).toEqual([{ title: 'Send report', context: 'Alice will send the report.' }]);
  expect(result.droppedTasks).toBe(1);
  expect(result.provenance!.droppedTasks).toBe(1);
  const stored = sqlite.query('SELECT summary, extracted_tasks AS tasks FROM transcripts WHERE recording_id=?').get(recordingId) as { summary: string; tasks: string };
  expect(JSON.parse(stored.summary).overview).toBe('Report due.');
  expect(JSON.parse(stored.tasks)).toHaveLength(1);
  const cached = await analyzer.analyze(recordingId);
  expect(cached.droppedTasks).toBe(1);
  expect(cached.extractedTasks).toHaveLength(1);
});

test('an analysis with only verbatim evidence reports no dropped tasks', async () => {
  const result = await analyzerReturning({ summary: { overview: 'Report due.', keyPoints: [] }, extractedTasks: [{ title: 'Send report', context: 'Alice will send the report.' }] }).analyze(recordingId, true);
  expect(result.droppedTasks).toBe(0);
  expect(result.extractedTasks).toHaveLength(1);
});

test('an unparseable analysis is still rejected and nothing is saved', async () => {
  const before = sqlite.query('SELECT analyzed_at AS at FROM transcripts WHERE recording_id=?').get(recordingId) as { at: string };
  const analyzer = new RecordingAnalyzer((async () => Response.json({ model: 'm', choices: [{ finish_reason: 'stop', message: { content: 'not json' } }] })) as unknown as typeof fetch);
  await expect(analyzer.analyze(recordingId, true)).rejects.toThrow('AI returned an invalid analysis. Nothing was saved.');
  expect((sqlite.query('SELECT analyzed_at AS at FROM transcripts WHERE recording_id=?').get(recordingId) as { at: string }).at).toBe(before.at);
});

const analyzerAnswering = (content: string) => new RecordingAnalyzer((async () => Response.json({ model: 'm', choices: [{ finish_reason: 'stop', message: { content } }] })) as unknown as typeof fetch);

test('a rejected analysis says why, by structure only and without answer text', async () => {
  await expect(analyzerAnswering('Here you go:\n```json\n{"summary":{}}\n```').analyze(recordingId, true)).rejects.toThrow('AI returned an invalid analysis. Nothing was saved. (not JSON: 39 characters, starts with text, code fence)');
  const wrongShape = JSON.stringify({ summary: { overview: 'Secret overview.', keyPoints: [], mood: 'calm' }, extractedTasks: [{ title: 'Send report', context: 'Alice will send the report.', assignee: null }] });
  const error = await analyzerAnswering(wrongShape).analyze(recordingId, true).then(() => null, (reason: Error) => reason);
  expect(error!.message).toStartWith('AI returned an invalid analysis. Nothing was saved. (schema: ');
  expect(error!.message).toContain('unrecognized_keys at summary [mood]');
  expect(error!.message).toContain('at extractedTasks.#.assignee');
  expect(error!.message).not.toContain('Secret overview');
});

test('the analysis schema is offered to the provider as JSON Schema', async () => {
  put('aiConfig', JSON.stringify({ analysisProvider: 'custom', analysisModel: 'local-model', customBaseUrl: 'http://127.0.0.1:8080/v1' }));
  let format: any;
  const analyzer = new RecordingAnalyzer((async (_url: string, init: RequestInit) => {
    format = JSON.parse(String(init.body)).response_format;
    return Response.json({ model: 'local-model', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: { overview: 'Report due.', keyPoints: [] }, extractedTasks: [] }) } }] });
  }) as unknown as typeof fetch);
  try { await analyzer.analyze(recordingId, true); } finally { put('aiConfig', JSON.stringify({ analysisProvider: 'openai' })); }
  expect(format.type).toBe('json_schema');
  expect(format.json_schema.name).toBe('recording_analysis');
  expect(format.json_schema.schema.$schema).toBeUndefined();
  expect(format.json_schema.schema.required).toEqual(['summary', 'extractedTasks']);
  expect(format.json_schema.schema.properties.extractedTasks.items.required).toEqual(['title', 'context']);
  expect(format.json_schema.schema.properties.extractedTasks.items.additionalProperties).toBe(false);
});
