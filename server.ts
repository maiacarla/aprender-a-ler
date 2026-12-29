import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';

const PORT = 3000;
const app = express();
app.use(express.json({ limit: '16kb' }));

const audioAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const MAX_CACHE_ENTRIES = 350;
const ttsCache = new Map<string, string>();
let rateLimitedUntil = 0;

function setCache(key: string, base64Audio: string): void {
  if (ttsCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = ttsCache.keys().next().value;
    if (oldestKey) ttsCache.delete(oldestKey);
  }
  ttsCache.set(key, base64Audio);
}

function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const status = (err as { status?: number } | undefined)?.status;
  return (
    status === 429 ||
    msg.includes('429') ||
    msg.includes('Rate limit') ||
    msg.includes('too_many_requests') ||
    msg.includes('RESOURCE_EXHAUSTED')
  );
}

function buildStylePrompt(kind: string, slow: boolean, rawText = ''): string {
  const speedPart = slow
    ? 'Fala devagar e de forma bem pausada, articulando cada som com muita clareza.'
    : 'Fala com ritmo natural, claro e pausado para alunos do 1.º ano.';

  const wordNotes = [
    /\btatu\b/i.test(rawText)
      ? 'Na palavra "tatu", pronuncia /taˈtu/: a sílaba tónica é a segunda ("tu"), mas a primeira sílaba ("ta") é aberta /ta/ (como "tá"), nunca fechada /tɐ/.'
      : '',
    /\bpote\b/i.test(rawText)
      ? 'Na palavra "pote", pronuncia /ˈpɔtɨ/: a primeira sílaba ("po") é aberta /pɔ/ (como "pó"), nunca fechada /po/.'
      : '',
    /(?<![a-zA-ZÀ-ÿ])papá(?![a-zA-ZÀ-ÿ])/i.test(rawText)
      ? 'Na palavra "papá", pronuncia /pɐˈpa/: a primeira sílaba ("pa") é suave/reduzida /pɐ/ e a segunda sílaba ("pá") é aberta e tónica.'
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  if (kind === 'syllable') {
    return (
      'Lê em voz alta exatamente esta sílaba em Português Europeu (pt-PT). ' +
      'Voz feminina clara e pausada. ' +
      speedPart
    );
  }

  if (kind === 'phoneme') {
    return (
      'Lê em voz alta exatamente este texto em Português Europeu (pt-PT), uma única vez. ' +
      'Voz feminina clara e natural. ' +
      speedPart
    );
  }

  return (
    'Lê em voz alta exatamente este texto em Português Europeu (pt-PT). ' +
    'Voz feminina clara e calorosa, com sotaque de Portugal. ' +
    (wordNotes ? `${wordNotes} ` : '') +
    speedPart
  );
}

app.post('/api/tts', async (req, res) => {
  try {
    const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const slow = Boolean(req.body?.slow);
    const kind =
      req.body?.kind === 'syllable' || req.body?.kind === 'phoneme' || req.body?.kind === 'word'
        ? req.body.kind
        : 'word';

    if (!rawText || rawText.length > 220) {
      res.status(400).json({ error: 'Texto inválido para síntese de voz.' });
      return;
    }

    if (/^(?:vogal\s+)?[aeiouáéíóú]$/i.test(rawText)) {
      res.status(200).json({ audioBase64: null, fallback: 'browser' });
      return;
    }

    const cacheKey = `v3|${kind}|${slow ? '1' : '0'}|${rawText}`;
    const cached = ttsCache.get(cacheKey);
    if (cached) {
      res.json({ audioBase64: cached, mimeType: 'audio/wav', cached: true });
      return;
    }

    if (!process.env.GEMINI_API_KEY || Date.now() < rateLimitedUntil) {
      res.status(200).json({ audioBase64: null, fallback: 'browser' });
      return;
    }

    const interaction = await audioAi.interactions.create({
      model: 'gemini-3.8-flash-lite-tts',
      input: [
        {
          type: 'text',
          text: rawText,
          annotations: [
            {
              type: 'speech_metadata',
              style: buildStylePrompt(kind, slow, rawText),
            },
          ],
        },
      ],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [
          {
            language: 'pt-PT',
            voice: 'Kore',
          },
        ],
      },
      store: false,
    });

    const audioData = interaction.output_audio?.data;
    if (!audioData) {
      res.status(200).json({ audioBase64: null, fallback: 'browser' });
      return;
    }

    setCache(cacheKey, audioData);
    res.json({ audioBase64: audioData, mimeType: 'audio/wav', cached: false });
  } catch (err) {
    if (isRateLimitError(err)) {
      rateLimitedUntil = Date.now() + 30 * 60 * 1000;
    }
    res.status(200).json({ audioBase64: null, fallback: 'browser' });
  }
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Sílaba Viva server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
