const MODEL = process.env.GEMINI_IOS_MODEL || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const TIMEZONE = process.env.TIMEZONE || 'Europe/Moscow';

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

function cleanForVoice(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*#_~`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function wantsWebSearch(text) {
  const actionRegex =
    /(позвони|набери|звонок|ютуб|youtube|открой|включи видео|телеграм|телегу|тг\b|почт|письм|email)/i;
  if (actionRegex.test(text)) return false;

  const searchRegex =
    /(погугли|найди в интернете|новости|курс |погода|сколько стоит|цена |кто выиграл|счёт матча|сегодня|последние события)/i;
  return searchRegex.test(text);
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return false;

  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: `🎩 Альфред (iPhone):\n${text}` }),
  });
  return res.ok;
}

async function sendEmail({ subject, body, to }) {
  const apiKey = process.env.RESEND_API_KEY;
  const targetEmail = to || process.env.DEFAULT_TO_EMAIL;
  const fromEmail = process.env.FROM_EMAIL || 'Alfred <onboarding@resend.dev>';
  if (!apiKey || !targetEmail) return false;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [targetEmail],
      subject: subject || 'Сообщение от Альфреда',
      text: body,
    }),
  });
  return res.ok;
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method !== 'POST') {
    return res.status(200).json({
      speech: 'Альфред для iPhone на связи, сэр.',
      action: 'none',
      target: '',
      url: '',
    });
  }

  let body = {};
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
  } catch {
    body = {};
  }

  const text = String(body.text || '').trim();
  if (!text) {
    return res.status(200).json({
      speech: 'Я вас не расслышал, сэр. Повторите.',
      action: 'none',
      target: '',
      url: '',
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(200).json({
      speech: 'Не найден ключ Gemini API в настройках Vercel, сэр.',
      action: 'none',
      target: '',
      url: '',
    });
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${apiKey}`;

  try {
    // 1. Ветка живого Google-поиска (если спрашивают про новости, курсы, погоду)
    if (wantsWebSearch(text)) {
      const searchRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: {
            parts: [
              {
                text: `Ты — Альфред, личный голосовой ИИ-ассистент Брюса Уэйна в его iPhone. Стиль: умный, собранный, с лёгкой иронией дворецкого, обращение «сэр» или «Брюс». Отвечай по-русски кратко (1–3 предложения) без Markdown и ссылок. Сейчас: ${getCurrentDateTime()}.`,
              },
            ],
          },
          contents: [{ role: 'user', parts: [{ text }] }],
          tools: [{ google_search: {} }],
          generationConfig: { maxOutputTokens: 250, temperature: 0.5 },
        }),
      });

      const searchData = await searchRes.json();
      const raw = (searchData?.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || '')
        .join(' ');

      return res.status(200).json({
        speech: cleanForVoice(raw) || 'Не удалось найти свежие данные, сэр.',
        action: 'none',
        target: '',
        url: '',
      });
    }

    // 2. Основная ветка: умные ответы + системные действия на iPhone
    const systemPrompt = [
      'Ты — Альфред, личный голосовой ассистент Брюса Уэйна в его iPhone (аналог Джарвиса).',
      'Обращайся к пользователю «сэр» или «Брюс». Стиль: собранный, умный, с лёгкой сухой иронией дворецкого.',
      'Поле speech должно быть живым текстом на русском для озвучки в наушники (1–3 предложения, без Markdown, звёздочек и эмодзи).',
      `Текущая дата и время: ${getCurrentDateTime()}.`,
      'Выбирай action строго по смыслу запроса:',
      '- "call": если просят позвонить кому-то. В target запиши имя контакта строго в ИМЕНИТЕЛЬНОМ падеже (например, «Позвони маме» -> target: "Мама", «Набери Саше» -> target: "Саша").',
      '- "youtube": если просят открыть или найти видео на YouTube. В target запиши чистый поисковый запрос для YouTube.',
      '- "open_url": если просят открыть конкретный сайт. В url запиши полный https:// адрес.',
      '- "telegram": если просят скинуть/записать сообщение или заметку в Telegram. В body запиши текст сообщения.',
      '- "email": если просят отправить письмо на почту. Заполни subject и body.',
      '- "none": для всех остальных вопросов, бесед, объяснений и советов.',
    ].join(' ');

    const geminiRes = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: {
          temperature: 0.5,
          maxOutputTokens: 320,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              speech: { type: 'STRING' },
              action: {
                type: 'STRING',
                enum: ['none', 'call', 'youtube', 'open_url', 'telegram', 'email'],
              },
              target: { type: 'STRING' },
              url: { type: 'STRING' },
              subject: { type: 'STRING' },
              body: { type: 'STRING' },
            },
            required: ['speech', 'action'],
          },
        },
      }),
    });

    const data = await geminiRes.json();
    const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';

    let parsed = { speech: 'Сбой ответа модели, сэр.', action: 'none' };
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      parsed = { speech: cleanForVoice(rawJson), action: 'none' };
    }

    let finalSpeech = cleanForVoice(parsed.speech) || 'Готово, сэр.';
    let finalAction = parsed.action || 'none';
    let finalTarget = String(parsed.target || '').trim();
    let finalUrl = String(parsed.url || '').trim();

    // Выполняем серверные действия (Telegram / Email) сразу на Vercel
    if (finalAction === 'telegram') {
      const ok = await sendTelegram(parsed.body || finalTarget || text);
      if (!ok) finalSpeech = 'Не удалось отправить сообщение в Telegram, сэр.';
      finalAction = 'none';
    } else if (finalAction === 'email') {
      const ok = await sendEmail({
        subject: parsed.subject,
        body: parsed.body || text,
      });
      if (!ok) finalSpeech = 'Не удалось отправить письмо, сэр.';
      finalAction = 'none';
    } else if (finalAction === 'youtube' && finalTarget) {
      // Universal Link автоматически откроет приложение YouTube на iPhone
      finalUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(finalTarget)}`;
      finalAction = 'open_url';
    }

    return res.status(200).json({
      speech: finalSpeech,
      action: finalAction,
      target: finalTarget,
      url: finalUrl,
    });
  } catch (err) {
    console.error('iOS endpoint error:', err);
    return res.status(200).json({
      speech: 'Потеряна связь с сервером, сэр. Повторите запрос.',
      action: 'none',
      target: '',
      url: '',
    });
  }
};
