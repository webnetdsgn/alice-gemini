module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(200).send('Alice + Gemini webhook works');
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  const version = body?.version || '1.0';
  const rawCommand = (body?.request?.command || '').trim().toLowerCase();
  const utterance = (body?.request?.original_utterance || rawCommand).trim();

  // Ответ на технические проверки Яндекса (чтобы не тратить токены)
  if (rawCommand === 'ping') {
    return res.status(200).json({
      version,
      response: { text: 'pong', end_session: true },
    });
  }

  // Первый запуск навыка без вопроса
  if (!utterance) {
    return res.status(200).json({
      version,
      response: {
        text: 'На связи. Какой вопрос?',
        end_session: false,
      },
    });
  }

  // Выход из навыка
  if (['хватит', 'выход', 'пока', 'стоп'].includes(rawCommand)) {
    return res.status(200).json({
      version,
      response: {
        text: 'До связи!',
        end_session: true,
      },
    });
  }

  try {
    const apiKey = process.env.GEMINI_API_KEY;
    const model = 'gemini-3.5-flash-lite'; // Можно поменять на gemini-3.8-flash или gemini-4-hydrogen
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

    const geminiRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: {
          parts: [
            {
              text: 'Ты голосовой ассистент в умной колонке. Отвечай на русском языке максимально кратко (1–3 предложения), живо и по делу. Не используй Markdown, списки, звёздочки и эмодзи.',
            },
          ],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: utterance }],
          },
        ],
        generationConfig: {
          maxOutputTokens: 180,
          temperature: 0.7,
        },
      }),
    });

    const data = await geminiRes.json();
    let answer =
      data?.candidates?.[0]?.content?.parts?.[0]?.text ||
      'Модель не ответила. Попробуй спросить ещё раз.';

    // Очистка от спецсимволов и обрезка под лимит Алисы
    answer = answer.replace(/[*#_`]/g, '').trim().slice(0, 1000);

    return res.status(200).json({
      version,
      response: {
        text: answer,
        end_session: false,
      },
    });
  } catch (error) {
    return res.status(200).json({
      version,
      response: {
        text: 'Ошибка связи с сервером. Повтори запрос.',
        end_session: false,
      },
    });
  }
};

