const MODEL = (
  process.env.GEMINI_IOS_MODEL ||
  process.env.GEMINI_MODEL ||
  'gemini-3.5-flash-lite'
).trim();
const TIMEZONE = process.env.TIMEZONE || 'Europe/Moscow';
const GEMINI_TIMEOUT_MS = 9000;
const ACTION_TIMEOUT_MS = 4500;

const ALLOWED_ACTIONS = new Set([
  'none',
  'call',
  'youtube',
  'open_url',
  'telegram',
  'email',
]);

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    speech: {
      type: 'STRING',
      description:
        'Короткий живой ответ Альфреда на русском языке для озвучки в наушники (1–3 предложения, без Markdown, звёздочек, ссылок и эмодзи).',
    },
    action: {
      type: 'STRING',
      enum: ['none', 'call', 'youtube', 'open_url', 'telegram', 'email'],
      description: 'Системное действие для выполнения.',
    },
    target: {
      type: 'STRING',
      description:
        'Для action="call" — имя контакта строго в ИМЕНИТЕЛЬНОМ падеже с заглавной буквы (например, «Позвони маме» -> "Мама"). Для action="youtube" — чистый поисковый запрос для YouTube. Иначе пустая строка.',
    },
    url: {
      type: 'STRING',
      description:
        'Для action="open_url" — полный адрес сайта, начинающийся с https://. Иначе пустая строка.',
    },
    subject: {
      type: 'STRING',
      description:
        'Для action="email" — короткая тема письма. Иначе пустая строка.',
    },
    body: {
      type: 'STRING',
      description:
        'Для action="telegram" или action="email" — полный текст сообщения или письма. Иначе пустая строка.',
    },
  },
  required: ['speech', 'action', 'target', 'url', 'subject', 'body'],
};

function getCurrentDateTime() {
  try {
    return new Intl.DateTimeFormat('ru-RU', {
      timeZone: TIMEZONE,
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(new Date());
  } catch {
    return new Date().toISOString();
  }
}

function cleanForVoice(text, maxLen = 900) {
  if (!text) return '';
  let out = String(text)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .replace(/[*#_~`>]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .trim();

  if (out.length <= maxLen) return out;

  const sliced = out.slice(0, maxLen);
  const lastPunct = Math.max(
    sliced.lastIndexOf('.'),
    sliced.lastIndexOf('!'),
    sliced.lastIndexOf('?')
  );
  return lastPunct > maxLen * 0.5
    ? sliced.slice(0, lastPunct + 1)
    : `${sliced.trim()}...`;
}

function parseRequestBody(req) {
  try {
    const raw = req.body;
    if (!raw) return {};

    if (Buffer.isBuffer(raw)) {
      const str = raw.toString('utf8').trim();
      if (!str) return {};
      const parsed = JSON.parse(str);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed
        : {};
    }

    if (typeof raw === 'string') {
      const str = raw.trim();
      if (!str) return {};
      const parsed = JSON.parse(str);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed
        : {};
    }

    if (typeof raw === 'object' && !Array.isArray(raw)) {
      return raw;
    }

    return {};
  } catch (err) {
    console.error('Failed to parse req.body in /api/ios:', err.message || err);
    return {};
  }
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function extractModelText(data, joinWith = '') {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const visibleParts = parts.filter(
    (p) => !p.thought && typeof p.text === 'string'
  );
  const source = visibleParts.length > 0 ? visibleParts : parts;
  return source
    .map((p) => p.text || '')
    .join(joinWith)
    .trim();
}

function wantsWebSearch(text) {
  const actionRegex =
    /(позвони|набери|звонок|вызови|ютуб|youtube|открой|включи видео|телеграм|телегу|тг\b|telegram|почт|письм|имейл|емейл|email|e-mail)/i;
  if (actionRegex.test(text)) return false;

  const searchRegex =
    /(погугли|загугли|найди в интернете|поищи в интернете|поищи|новости|курс\b|курсы\b|погода|погоду|сколько стоит|цена\b|цены\b|кто выиграл|счёт матча|счет матча|что сегодня|последние события|актуальн|когда вышел|сейчас в мире)/i;
  return searchRegex.test(text);
}

function normalizeContactName(name) {
  const cleaned = String(name || '')
    .replace(/^["'«»]+|["'«»]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function normalizeUrl(rawUrl) {
  const cleaned = String(rawUrl || '').trim();
  if (!cleaned) return '';
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  return `https://${cleaned}`;
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    console.error('Telegram env vars missing: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID');
    return {
      ok: false,
      speech:
        'Модуль Telegram пока не настроен в переменных окружения Vercel, сэр.',
    };
  }

  try {
    const res = await fetchWithTimeout(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: `🎩 Альфред (iPhone):\n${text}`,
        }),
      },
      ACTION_TIMEOUT_MS
    );

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      console.error('Telegram API error:', res.status, errBody);
      return {
        ok: false,
        speech: `Не удалось отправить сообщение в Telegram, код ${res.status}, сэр.`,
      };
    }

    return { ok: true };
  } catch (err) {
    console.error('Telegram network error:', err);
    return {
      ok: false,
      speech: 'Сбой соединения с Telegram API, сэр.',
    };
  }
}

async function sendEmail({ subject, body }) {
  const apiKey = process.env.RESEND_API_KEY;
  const targetEmail = process.env.DEFAULT_TO_EMAIL;
  const fromEmail = process.env.FROM_EMAIL || 'Alfred <onboarding@resend.dev>';

  if (!apiKey || !targetEmail) {
    console.error('Email env vars missing: RESEND_API_KEY or DEFAULT_TO_EMAIL');
    return {
      ok: false,
      speech:
        'Почтовый модуль пока не настроен в переменных окружения Vercel, сэр.',
    };
  }

  try {
    const res = await fetchWithTimeout(
      'https://api.resend.com/emails',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [targetEmail],
          subject: String(subject || '').trim() || 'Сообщение от Альфреда',
          text: String(body || '').trim(),
        }),
      },
      ACTION_TIMEOUT_MS
    );

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      console.error('Resend API error:', res.status, errBody);
      return {
        ok: false,
        speech: `Не удалось отправить письмо через Resend, код ${res.status}, сэр.`,
      };
    }

    return { ok: true };
  } catch (err) {
    console.error('Resend network error:', err);
    return {
      ok: false,
      speech: 'Сбой соединения с почтовым сервисом, сэр.',
    };
  }
}

function sendJson(res, payload) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.status(200).json({
    speech: String(payload.speech || 'Готово, сэр.'),
    action: String(payload.action || 'none'),
    target: String(payload.target || ''),
    url: String(payload.url || ''),
  });
}

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') {
      return sendJson(res, {
        speech: 'Альфред для iPhone на связи, сэр.',
        action: 'none',
        target: '',
        url: '',
      });
    }

    const body = parseRequestBody(req);
    const text = String(body.text || '').trim();

    if (!text) {
      return sendJson(res, {
        speech: 'Я вас не расслышал, сэр. Повторите запрос.',
        action: 'none',
        target: '',
        url: '',
      });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error('Missing GEMINI_API_KEY in /api/ios');
      return sendJson(res, {
        speech: 'Не найден ключ Gemini API в настройках Vercel, сэр.',
        action: 'none',
        target: '',
        url: '',
      });
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${apiKey}`;

    // 1. Ветка живого веб-поиска Google Search
    if (wantsWebSearch(text)) {
      const searchSystemPrompt = [
        'Ты — Альфред, личный голосовой ИИ-ассистент Брюса Уэйна на базе Google Gemini в его iPhone.',
        'Стиль: острый ум, собранность, лёгкая сухая ирония дворецкого без заискивания и воды. Обращайся к пользователю «сэр» или «Брюс».',
        'Отвечай на русском языке кратко и по делу (1–3 предложения) для озвучки в наушники.',
        'Не используй Markdown, списки, звёздочки, ссылки и эмодзи.',
        `Текущая дата и время: ${getCurrentDateTime()}.`,
      ].join(' ');

      const searchRes = await fetchWithTimeout(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: searchSystemPrompt }] },
            contents: [{ role: 'user', parts: [{ text }] }],
            tools: [{ google_search: {} }],
            generationConfig: {
              maxOutputTokens: 1024,
            },
          }),
        },
        GEMINI_TIMEOUT_MS
      );

      if (searchRes.ok) {
        const searchData = await searchRes.json();
        const rawAnswer = extractModelText(searchData, ' ');

        return sendJson(res, {
          speech:
            cleanForVoice(rawAnswer) ||
            'Не удалось получить актуальные данные по вашему запросу, сэр.',
          action: 'none',
          target: '',
          url: '',
        });
      }

      const errText = await searchRes.text().catch(() => '');
      console.error(
        'Gemini Search API error:',
        searchRes.status,
        MODEL,
        errText
      );

      // Если на Free Tier исчерпана или недоступна квота именно на google_search (429),
      // отвечаем через основную модель без инструмента поиска, честно предупреждая о лимите 429
      if (searchRes.status === 429) {
        const fallbackRes = await fetchWithTimeout(
          endpoint,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              system_instruction: {
                parts: [
                  {
                    text: `${searchSystemPrompt} Важно: квота живого поиска Google Search сейчас недоступна (код 429 на бесплатном тарифе ключа). Не выдумывай текущую погоду, курсы или новости — коротко упомяни лимит веб-поиска (код 429) и при возможности дай краткую справку из общих знаний.`,
                  },
                ],
              },
              contents: [{ role: 'user', parts: [{ text }] }],
              generationConfig: {
                maxOutputTokens: 1024,
              },
            }),
          },
          GEMINI_TIMEOUT_MS
        );

        if (fallbackRes.ok) {
          const fallbackData = await fallbackRes.json();
          const fallbackAnswer = extractModelText(fallbackData, ' ');
          if (fallbackAnswer) {
            return sendJson(res, {
              speech: cleanForVoice(fallbackAnswer),
              action: 'none',
              target: '',
              url: '',
            });
          }
        }
      }

      return sendJson(res, {
        speech: `Ошибка Gemini API при поиске, код ${searchRes.status}, сэр. Проверьте логи Vercel.`,
        action: 'none',
        target: '',
        url: '',
      });
    }

    // 2. Основная ветка: Structured JSON output + действия
    const systemPrompt = [
      'Ты — Альфред, личный голосовой ИИ-ассистент Брюса Уэйна на базе Google Gemini в его iPhone.',
      'Если спрашивают, кто ты — отвечай, что ты Альфред, личный ассистент на базе Google Gemini.',
      'Стиль: острый ум, собранность, лёгкая сухая ирония дворецкого без заискивания и лишней воды. Обращайся к пользователю «сэр» или «Брюс».',
      'Поле speech всегда заполняй коротким живым ответом на русском языке для озвучки в наушники (1–3 предложения, строго без Markdown, звёздочек, ссылок и эмодзи). Никогда не заканчивай шаблонным «Чем могу помочь?».',
      `Текущая дата и время: ${getCurrentDateTime()}.`,
      'Правила выбора поля action:',
      '- "call": пользователь просит позвонить или набрать контакт. В target запиши имя контакта строго в ИМЕНИТЕЛЬНОМ падеже с заглавной буквы без лишних слов (например: «Позвони маме» -> target: "Мама", «Набери Саше» -> target: "Саша", «Позвони папе» -> target: "Папа").',
      '- "youtube": пользователь просит найти или включить видео/ролик на YouTube. В target запиши чистый поисковый запрос.',
      '- "open_url": пользователь просит открыть конкретный сайт или веб-страницу. В url запиши полный адрес с https://.',
      '- "telegram": пользователь просит отправить, скинуть или записать сообщение/заметку в Telegram. В body запиши текст сообщения.',
      '- "email": пользователь просит отправить электронное письмо на почту. В subject запиши тему, а в body — текст письма.',
      '- "none": все остальные вопросы, разговоры, советы, рассуждения и ответы.',
    ].join(' ');

    const geminiRes = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text }] }],
          generationConfig: {
            maxOutputTokens: 1024,
            responseMimeType: 'application/json',
            responseSchema: RESPONSE_SCHEMA,
          },
        }),
      },
      GEMINI_TIMEOUT_MS
    );

    if (!geminiRes.ok) {
      const errText = await geminiRes.text().catch(() => '');
      console.error('Gemini API error:', geminiRes.status, MODEL, errText);
      return sendJson(res, {
        speech: `Ошибка Gemini API, код ${geminiRes.status}, сэр. Подробности записаны в логи Vercel.`,
        action: 'none',
        target: '',
        url: '',
      });
    }

    const data = await geminiRes.json();
    const rawJsonText = extractModelText(data, '')
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    if (!rawJsonText) {
      console.error('Gemini empty response in /api/ios:', JSON.stringify(data));
      return sendJson(res, {
        speech:
          'Модель вернула пустой ответ, сэр. Попробуйте переформулировать запрос.',
        action: 'none',
        target: '',
        url: '',
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawJsonText);
    } catch (parseErr) {
      console.error(
        'Failed to parse Gemini JSON output:',
        parseErr.message,
        rawJsonText
      );
      parsed = {
        speech: cleanForVoice(rawJsonText) || 'Готово, сэр.',
        action: 'none',
        target: '',
        url: '',
        subject: '',
        body: '',
      };
    }

    let finalSpeech = cleanForVoice(parsed.speech) || 'Готово, сэр.';
    let finalAction = ALLOWED_ACTIONS.has(parsed.action)
      ? parsed.action
      : 'none';
    let finalTarget = String(parsed.target || '').trim();
    let finalUrl = String(parsed.url || '').trim();
    const subject = String(parsed.subject || '').trim();
    const messageBody = String(parsed.body || '').trim();

    // 3. Серверные действия выполняем сразу внутри /api/ios
    if (finalAction === 'telegram') {
      const tgResult = await sendTelegram(messageBody || finalTarget || text);
      if (!tgResult.ok) {
        finalSpeech = tgResult.speech;
      }
      finalAction = 'none';
      finalTarget = '';
      finalUrl = '';
    } else if (finalAction === 'email') {
      const emailResult = await sendEmail({
        subject,
        body: messageBody || finalTarget || text,
      });
      if (!emailResult.ok) {
        finalSpeech = emailResult.speech;
      }
      finalAction = 'none';
      finalTarget = '';
      finalUrl = '';
    } else if (finalAction === 'youtube') {
      const query = finalTarget || messageBody || text;
      finalTarget = query;
      finalUrl =
        'https://www.youtube.com/results?search_query=' +
        encodeURIComponent(query);
      finalAction = 'open_url';
    } else if (finalAction === 'call') {
      finalTarget = normalizeContactName(finalTarget);
      finalUrl = '';
      if (!finalTarget) {
        finalAction = 'none';
        finalSpeech =
          'Не расслышал имя контакта для звонка, сэр. Уточните, кому позвонить.';
      }
    } else if (finalAction === 'open_url') {
      finalUrl = normalizeUrl(finalUrl || finalTarget);
      finalTarget = '';
      if (!finalUrl) {
        finalAction = 'none';
      }
    } else {
      finalAction = 'none';
      finalTarget = '';
      finalUrl = '';
    }

    return sendJson(res, {
      speech: finalSpeech,
      action: finalAction,
      target: finalTarget,
      url: finalUrl,
    });
  } catch (err) {
    console.error('Unhandled /api/ios runtime error:', err);
    const speech =
      err && err.name === 'AbortError'
        ? 'Превышено время ожидания ответа от Gemini, код 504, сэр. Повторите запрос.'
        : 'Внутренняя ошибка сервера, код 500, сэр. Проверьте логи Vercel.';

    return sendJson(res, {
      speech,
      action: 'none',
      target: '',
      url: '',
    });
  }
};
