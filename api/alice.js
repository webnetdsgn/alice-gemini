const FAST_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const PRO_MODEL = process.env.GEMINI_PRO_MODEL || 'gemini-3.8-flash';
const TIMEZONE = process.env.TIMEZONE || 'Europe/Moscow';
const GEMINI_TIMEOUT_MS = 3800;

// --- Вспомогательные функции ---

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

function cleanForVoice(text, maxLen = 960) {
  if (!text) return '';
  let out = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*#_~>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (out.length <= maxLen) return out;

  // Обрезаем аккуратно по концу предложения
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

function fitToBytes(obj, key, maxBytes = 880) {
  const arr = Array.isArray(obj[key]) ? [...obj[key]] : [];
  while (
    arr.length > 0 &&
    Buffer.byteLength(JSON.stringify({ ...obj, [key]: arr }), 'utf8') > maxBytes
  ) {
    arr.shift();
  }
  return arr;
}

function fitHistory(stateObj, maxBytes = 900) {
  const h = Array.isArray(stateObj.h) ? [...stateObj.h] : [];
  while (
    h.length > 2 &&
    Buffer.byteLength(JSON.stringify({ ...stateObj, h }), 'utf8') > maxBytes
  ) {
    h.splice(0, 2);
  }
  return h;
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

// --- Инструменты (Руки Альфреда) ---

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    return 'Модуль Telegram уже встроен, сэр, но в настройках Vercel пока не добавлены TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID.';
  }

  const res = await fetchWithTimeout(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: `🎩 Альфред:\n${text}`,
      }),
    },
    1800
  );

  if (!res.ok) {
    console.error('Telegram error:', await res.text());
    return 'Не удалось доставить сообщение в Telegram, сэр. Проверьте токен и ID чата.';
  }
  return 'Отправил в Telegram, сэр.';
}

async function sendEmail({ subject, body, to }) {
  const apiKey = process.env.RESEND_API_KEY;
  const targetEmail = to || process.env.DEFAULT_TO_EMAIL;
  const fromEmail = process.env.FROM_EMAIL || 'Alfred <onboarding@resend.dev>';

  if (!apiKey || !targetEmail) {
    return 'Почтовый модуль готов, сэр, осталось добавить RESEND_API_KEY и DEFAULT_TO_EMAIL в настройки Vercel.';
  }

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
        subject: subject || 'Сообщение от Альфреда',
        text: body,
      }),
    },
    1800
  );

  if (!res.ok) {
    console.error('Resend error:', await res.text());
    return 'Почтовый сервер отклонил отправку, сэр. Подробности в логах Vercel.';
  }
  return `Письмо отправлено, сэр. Тема: ${subject || 'без темы'}.`;
}

async function triggerCustomWebhook({ event, payload }) {
  const url = process.env.CUSTOM_WEBHOOK_URL;
  if (!url) {
    return 'Внешний вебхук пока не настроен, сэр. Добавьте CUSTOM_WEBHOOK_URL в Vercel.';
  }

  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'alfred_alice',
        event: event || 'command',
        payload: payload || '',
        timestamp: new Date().toISOString(),
      }),
    },
    1800
  );

  if (!res.ok) {
    return 'Внешний сервис не принял команду, сэр.';
  }
  return `Команда «${event}» передана системе, сэр.`;
}

// --- Схемы инструментов для Gemini ---

const FUNCTION_DECLARATIONS = [
  {
    name: 'remember_fact',
    description:
      'Сохранить важный факт о пользователе, задачу, идею или заметку в долговременную память навсегда. Вызывай, когда пользователь говорит «запомни», «запиши в память», «не забудь».',
    parameters: {
      type: 'OBJECT',
      properties: {
        fact: {
          type: 'STRING',
          description: 'Короткая формулировка факта или заметки (до 90 символов)',
        },
      },
      required: ['fact'],
    },
  },
  {
    name: 'forget_fact',
    description:
      'Удалить факт из долговременной памяти по ключевому слову или очистить всё, если передано ALL.',
    parameters: {
      type: 'OBJECT',
      properties: {
        keyword: {
          type: 'STRING',
          description: 'Ключевое слово для удаления факта или слово ALL для полной очистки',
        },
      },
      required: ['keyword'],
    },
  },
  {
    name: 'send_telegram',
    description:
      'Отправить текстовое сообщение, заметку, идею или список дел пользователю в Telegram.',
    parameters: {
      type: 'OBJECT',
      properties: {
        text: {
          type: 'STRING',
          description: 'Полный текст сообщения для отправки в Telegram',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'send_email',
    description:
      'Отправить электронное письмо на почту пользователя или указанный email.',
    parameters: {
      type: 'OBJECT',
      properties: {
        subject: {
          type: 'STRING',
          description: 'Короткая тема письма',
        },
        body: {
          type: 'STRING',
          description: 'Текст письма',
        },
        to: {
          type: 'STRING',
          description: 'Email получателя (необязательно, если отправка себе)',
        },
      },
      required: ['subject', 'body'],
    },
  },
  {
    name: 'trigger_webhook',
    description:
      'Запустить внешний сценарий автоматизации (Make, n8n, умный дом), если пользователь просит запустить сценарий или автоматизацию.',
    parameters: {
      type: 'OBJECT',
      properties: {
        event: {
          type: 'STRING',
          description: 'Название события или команды',
        },
        payload: {
          type: 'STRING',
          description: 'Дополнительный текст или параметры',
        },
      },
      required: ['event'],
    },
  },
];

// --- Определение интента (поиск vs действия) ---

function wantsWebSearch(text) {
  const actionRegex =
    /(телеграм|телегу|тг\b|почт|письм|имейл|email|запомни|запиши|забудь|удали из памяти|сценарий|вебхук)/i;
  if (actionRegex.test(text)) return false;

  const searchRegex =
    /(погугли|найди в интернете|поищи|новости|курс |погода|сколько стоит|цена |кто выиграл|счёт матча|что сегодня|последние события|актуальн|когда вышел|сейчас в мире)/i;
  return searchRegex.test(text);
}

// --- Главный обработчик ---

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(200).send('Alfred MAX (Alice + Gemini) is online');
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  const version = body?.version || '1.0';
  const rawCommand = (body?.request?.command || '').trim().toLowerCase();
  const utterance = (body?.request?.original_utterance || rawCommand).trim();

  // Технический ping Яндекса
  if (rawCommand === 'ping') {
    return res.status(200).json({
      version,
      response: { text: 'pong', end_session: true },
    });
  }

  // Читаем состояние текущей сессии и долговременную память пользователя
  const prevSession = body?.state?.session || {};
  const sessionState = {
    h: Array.isArray(prevSession.h) ? prevSession.h : [],
    pro: Boolean(prevSession.pro),
    detail: Boolean(prevSession.detail),
    last: typeof prevSession.last === 'string' ? prevSession.last : '',
  };

  const userMemory = Array.isArray(body?.state?.user?.mem)
    ? body.state.user.mem
    : [];

  const reply = (text, { end = false, userStateUpdate = null } = {}) => {
    const cleanText = cleanForVoice(text) || 'Готово, сэр.';
    sessionState.last = cleanText.slice(0, 220);
    sessionState.h = fitHistory(sessionState, 880);

    const payload = {
      version,
      response: {
        text: cleanText,
        end_session: end,
      },
      session_state: sessionState,
    };

    if (userStateUpdate) {
      payload.user_state_update = userStateUpdate;
    }
    return res.status(200).json(payload);
  };

  // Первый запуск без фразы
  if (!utterance) {
    return reply('Альфред на связи, сэр. Слушаю вас.');
  }

  // --- Мгновенные локальные команды (0 мс, 0 токенов) ---

  if (/^(хватит|выход|пока|стоп|отбой|закройся|до свидания)$/.test(rawCommand)) {
    return reply('Отключаюсь, сэр. Буду на связи.', { end: true });
  }

  if (/^(повтори|что ты сказал|ещё раз|еще раз)$/.test(rawCommand)) {
    return reply(
      sessionState.last || 'Я ещё ничего не успел сказать в этой сессии, сэр.'
    );
  }

  if (/^(очисти чат|забудь разговор|сбрось контекст|новая тема)$/.test(rawCommand)) {
    sessionState.h = [];
    return reply('Контекст разговора очищен, сэр. Начинаем с чистого листа.');
  }

  if (/(умный режим|режим профи|режим про|думай глубже)/.test(rawCommand)) {
    sessionState.pro = true;
    return reply('Включил усиленный режим, сэр. Ответы станут глубже.');
  }

  if (/(быстрый режим|обычный режим|стандартный режим)/.test(rawCommand)) {
    sessionState.pro = false;
    return reply('Переключился на быстрый режим, сэр.');
  }

  if (/(подробный режим|отвечай подробнее|длинный режим)/.test(rawCommand)) {
    sessionState.detail = true;
    return reply('Понял, сэр. Буду отвечать развёрнуто.');
  }

  if (/(краткий режим|отвечай короче|короткий режим)/.test(rawCommand)) {
    sessionState.detail = false;
    return reply('Принято, сэр. Перехожу на максимально краткие ответы.');
  }

  if (/(что ты обо мне помнишь|покажи память|мои заметки|что в памяти)/.test(rawCommand)) {
    if (userMemory.length === 0) {
      return reply('Долговременная память пока пуста, сэр. Скажите «запомни», и я сохраню.');
    }
    return reply(`Вот что у меня записано, сэр: ${userMemory.join('. ')}.`);
  }

  // --- Подготовка запроса в Gemini ---

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return reply('Не найден ключ GEMINI_API_KEY в настройках Vercel, сэр.');
  }

  const activeModel = sessionState.pro ? PRO_MODEL : FAST_MODEL;
  const useSearch = wantsWebSearch(utterance);

  const memoryBlock =
    userMemory.length > 0
      ? `Долговременная память о Брюсе: ${userMemory.join('; ')}.`
      : 'Долговременная память пока пуста.';

  const lengthRule = sessionState.detail
    ? 'Отвечай развёрнуто (4–6 предложений), но удобно для восприятия на слух.'
    : 'Отвечай максимально кратко и ёмко (1–3 предложения).';

  const systemPrompt = [
    'Ты — Альфред, личный голосовой ИИ-ассистент Брюса Уэйна на базе нейросети Google Gemini, встроенный в умную колонку.',
    'Ты НЕ Алиса и НЕ Сбер Салют. Если спрашивают, кто ты — честно говори, что ты Альфред на базе Google Gemini.',
    'Стиль: острый ум, собранность, лёгкая сухая ирония дворецкого без заискивания и воды. Обращайся к пользователю «сэр» или «Брюс».',
    lengthRule,
    'Никогда не добавляй в конце шаблонное «Чем могу помочь?». Не используй Markdown, списки, звёздочки, ссылки и эмодзи — только живой текст для озвучки.',
    `Текущая дата и время: ${getCurrentDateTime()}.`,
    memoryBlock,
    'У тебя есть инструменты: сохранение/удаление долговременной памяти, отправка в Telegram, отправка на email и запуск вебхука. Если пользователь просит запомнить, записать, скинуть в Телеграм или отправить письмо — обязательно вызывай нужный инструмент, а не притворяйся, что сделал это.',
  ].join(' ');

  const contents = sessionState.h.map(([role, text]) => ({
    role: role === 'm' ? 'model' : 'user',
    parts: [{ text }],
  }));

  contents.push({
    role: 'user',
    parts: [{ text: utterance }],
  });

  const requestBody = {
    system_instruction: { parts: [{ text: systemPrompt }] },
    contents,
    tools: useSearch
      ? [{ google_search: {} }]
      : [{ function_declarations: FUNCTION_DECLARATIONS }],
    generationConfig: {
      maxOutputTokens: sessionState.detail ? 360 : 190,
      temperature: 0.65,
    },
  };

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${activeModel}:generateContent?key=${apiKey}`;
    const geminiRes = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      },
      GEMINI_TIMEOUT_MS
    );

    const data = await geminiRes.json();

    if (!geminiRes.ok) {
      console.error('Gemini API error:', geminiRes.status, JSON.stringify(data));
      if (sessionState.pro) {
        sessionState.pro = false;
        return reply(
          'Усиленная модель сейчас недоступна, сэр. Вернул быстрый режим, повторите вопрос.'
        );
      }
      return reply('Ошибка ответа от Gemini API, сэр. Детали записаны в логи Vercel.');
    }

    const parts = data?.candidates?.[0]?.content?.parts || [];
    const fnCall = parts.find((p) => p.functionCall)?.functionCall;

    // --- Обработка вызова инструментов (без второго круга к LLM, чтобы уложиться в 4,5 сек) ---
    if (fnCall) {
      const args = fnCall.args || {};
      let toolAnswer = 'Готово, сэр.';
      let userStateUpdate = null;

      if (fnCall.name === 'remember_fact' && args.fact) {
        const cleanFact = String(args.fact).trim().slice(0, 100);
        const nextMem = fitToBytes({ mem: [...userMemory, cleanFact] }, 'mem', 880);
        userStateUpdate = { mem: nextMem };
        toolAnswer = `Запомнил, сэр: ${cleanFact}.`;
      } else if (fnCall.name === 'forget_fact') {
        const kw = String(args.keyword || '').trim().toLowerCase();
        if (!kw || kw === 'all' || kw === 'всё' || kw === 'все') {
          userStateUpdate = { mem: [] };
          toolAnswer = 'Полностью очистил долговременную память, сэр.';
        } else {
          const nextMem = userMemory.filter(
            (item) => !item.toLowerCase().includes(kw)
          );
          userStateUpdate = { mem: nextMem };
          toolAnswer = `Удалил из памяти всё связанное с «${args.keyword}», сэр.`;
        }
      } else if (fnCall.name === 'send_telegram' && args.text) {
        toolAnswer = await sendTelegram(String(args.text));
      } else if (fnCall.name === 'send_email' && args.body) {
        toolAnswer = await sendEmail({
          subject: args.subject,
          body: String(args.body),
          to: args.to,
        });
      } else if (fnCall.name === 'trigger_webhook' && args.event) {
        toolAnswer = await triggerCustomWebhook({
          event: String(args.event),
          payload: args.payload,
        });
      }

      sessionState.h.push(
        ['u', utterance.slice(0, 120)],
        ['m', toolAnswer.slice(0, 150)]
      );

      return reply(toolAnswer, { userStateUpdate });
    }

    // --- Обычный текстовый ответ ---
    const rawText = parts
      .map((p) => p.text || '')
      .join(' ')
      .trim();

    const answer =
      cleanForVoice(rawText) || 'Модель промолчала, сэр. Попробуйте переформулировать.';

    sessionState.h.push(
      ['u', utterance.slice(0, 120)],
      ['m', answer.slice(0, 160)]
    );

    return reply(answer);
  } catch (err) {
    console.error('Webhook runtime error:', err);
    if (err.name === 'AbortError') {
      return reply(
        'Запрос занял слишком много времени, сэр. Скажите чуть короче или переключитесь на быстрый режим.'
      );
    }
    return reply('Сбой связи с сервером, сэр. Повторите запрос.');
  }
};
