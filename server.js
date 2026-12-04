
const fs = require('fs');
const express = require('express');
const http = require('http');
const os = require('os');
const QR = require('qrcode');
const { Server } = require('socket.io');

const app = express();
const srv = http.createServer(app);
const io = new Server(srv);

const BANK = require('./questions.json');
const PORT = process.env.PORT || 3000;

// AI PROVIDER SETTINGS
const KEY = process.env.MOONSHOT_API_KEY;
const MODEL = process.env.KIMI_MODEL || 'kimi-k2.5';

const GROQ_KEY = process.env.GROQ_API_KEY;
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
const ENABLE_KIMI_FALLBACK =
  process.env.ENABLE_KIMI_FALLBACK === 'true';

let groqUnavailable = false;
let kimiUnavailable = false;

const GAP = Math.max(1, Number(process.env.REVEAL_SECONDS) || 8);

const TOPICS = {
  'COM 111': 'Introduction to computing: computer vs computer system, generations of computers, types and classes of computers, hardware and peripherals, CPU components and the fetch-decode-execute cycle, volatile vs non-volatile memory, computer storage units (bit, byte, KB, MB, GB, TB, 1,024 conversions) and solving storage calculations, system vs application software, levels of programming languages, compilers, interpreters, assemblers, data processing methods, computer security, malware, ergonomics, network topologies, LAN/MAN/WAN, the internet, ISPs, cloud computing, IoT',

  'COM 113': 'Algorithms and apps: meaning and properties of an algorithm, writing algorithms in pseudocode, flowchart symbols (terminator, process, input/output, decision, connector, flow lines), tracing pseudocode and flowcharts, sequence, selection and iteration, solving problems with pseudocode and flowcharts, everyday applications (apps) and their uses in daily life',

  'COM 114': 'Introduction to statistics: meaning of statistics, scales of measurement (nominal, ordinal, interval, ratio), variables (qualitative, quantitative, discrete, continuous), sources of statistical data (primary, secondary), population, finite population, parameter vs statistic, sampling and why we sample, sampling frame, sampling error, advantages of sampling, key terms in sampling',

  'MTH 111': 'Logical reasoning: propositions (statements), logical symbols, negation, conjunction, disjunction, conditional, biconditional, exclusive or, truth tables, tautologies, contradictions, logical equivalence, De Morgan laws, converse, inverse, contrapositive, validity of arguments',

  'LED 101': 'Self leadership: meaning of leadership and self-leadership, importance of self-leadership, components of self-leadership (self-awareness, goal setting, self-motivation, self-discipline, self-confidence, positive thinking)',

  'LIB 101': 'Use of the library: purpose and uses of a library, types of libraries (academic, public, school, national, special), library resources and services, using the catalogue to find materials',

  'GNS 101': 'Use of English and study skills: importance of note-taking, note-taking methods (Cornell, outline, mind map), characteristics of language, language skills (listening, speaking, reading, writing), grammar and concord, correct usage'
};

// SPLIT COURSE DESCRIPTION INTO SUBTOPICS
function getSubtopics(subject) {
  return (TOPICS[subject] || '')
    .split(/, (?![^()]*\))/)
    .map(x => x.trim())
    .filter(Boolean);
}

const toks = t =>
  new Set(String(t).toLowerCase().match(/[a-z0-9]{3,}/g) || []);

function similar(a, b) {
  const A = toks(a);
  const B = toks(b);

  if (!A.size || !B.size) return false;

  let intersection = 0;

  A.forEach(x => {
    if (B.has(x)) intersection++;
  });

  const union = A.size + B.size - intersection;

  return union > 0 && intersection / union > 0.55;
}

function lanIP() {
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const item of interfaces || []) {
      if (item.family === 'IPv4' && !item.internal) {
        return item.address;
      }
    }
  }

  return 'localhost';
}

const BASE =
  process.env.BASE_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  `http://${lanIP()}:${PORT}`;

const rooms = {};

let SEEN = {};

try {
  SEEN = JSON.parse(fs.readFileSync('seen.json', 'utf8'));

  if (!SEEN || typeof SEEN !== 'object' || Array.isArray(SEEN)) {
    SEEN = {};
  }
} catch {
  SEEN = {};
}

function remember(subject, questions) {
  if (!SEEN[subject]) SEEN[subject] = [];

  SEEN[subject] = SEEN[subject]
    .concat(questions.map(q => q.q))
    .slice(-1000);

  try {
    fs.writeFileSync('seen.json', JSON.stringify(SEEN, null, 2));
  } catch (e) {
    console.log('Could not save seen.json:', e.message);
  }
}

const shuffle = arr =>
  arr.map(x => [Math.random(), x])
    .sort((a, b) => a[0] - b[0])
    .map(x => x[1]);

const board = r =>
  Object.entries(r.players)
    .map(([id, p]) => ({
      id,
      name: p.name,
      score: p.score
    }))
    .sort((a, b) => b.score - a.score);

const names = r =>
  Object.values(r.players).map(p => p.name);

app.get('/config', (req, res) => {
  const groqReady = !!GROQ_KEY && !groqUnavailable;
  const kimiReady = ENABLE_KIMI_FALLBACK && !!KEY && !kimiUnavailable;

  res.json({
    ai: groqReady || kimiReady,
    provider: groqReady ? 'Groq' : kimiReady ? 'Kimi' : 'Backup questions',
    model: groqReady ? GROQ_MODEL : kimiReady ? MODEL : null,
    subjects: Object.keys(TOPICS)
  });
});

app.use(express.static('public'));

// EXTRACT JSON SAFELY FROM AI RESPONSE
function extractJSON(raw) {
  if (typeof raw !== 'string') {
    throw new Error('The AI provider returned a response that was not text.');
  }

  const text = raw.trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');

  try {
    return JSON.parse(text);
  } catch {
    // Continue and search for a complete JSON value.
  }

  for (let start = 0; start < text.length; start++) {
    const first = text[start];

    if (first !== '{' && first !== '[') continue;

    const stack = [];
    let inString = false;
    let escaped = false;

    for (let i = start; i < text.length; i++) {
      const ch = text[i];

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }

        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === '{' || ch === '[') {
        stack.push(ch);
      } else if (ch === '}' || ch === ']') {
        const expected = ch === '}' ? '{' : '[';

        if (stack.pop() !== expected) break;

        if (stack.length === 0) {
          const candidate = text.slice(start, i + 1);

          try {
            return JSON.parse(candidate);
          } catch {
            break;
          }
        }
      }
    }
  }

  throw new Error('The AI provider did not return valid JSON.');
}

// CLEAN AND VALIDATE QUESTION FORMAT
function clean(questions) {
  if (!Array.isArray(questions)) return [];

  return questions
    .filter(q =>
      q &&
      typeof q.q === 'string' &&
      q.q.trim().length > 5 &&
      Array.isArray(q.o) &&
      q.o.length === 4 &&
      q.o.every(o => typeof o === 'string' && o.trim()) &&
      Number.isInteger(q.a) &&
      q.a >= 0 &&
      q.a < 4
    )
    .map(q => {
      const options = shuffle(
        q.o.map((text, index) => [
          text,
          index === q.a
        ])
      );

      return {
        q: q.q.trim().slice(0, 300),
        o: options.map(x => x[0].trim().slice(0, 120)),
        a: options.findIndex(x => x[1]),
        e: String(q.e || '').slice(0, 300)
      };
    });
}

// KIMI API REQUEST
async function kimi(messages) {
  if (!KEY) {
    throw new Error('MOONSHOT_API_KEY is missing.');
  }

  if (kimiUnavailable) {
    throw new Error('Kimi is unavailable.');
  }

  const response = await fetch(
    'https://api.moonshot.ai/v1/chat/completions',
    {
      method: 'POST',
      signal: AbortSignal.timeout(90000),

      headers: {
        Authorization: `Bearer ${KEY}`,
        'Content-Type': 'application/json'
      },

      body: JSON.stringify({
        model: MODEL,
        messages,
        temperature: 0.7,
        max_tokens: 6000
      })
    }
  );

  const data = await response.json();

  if (!response.ok) {
    const message = data.error?.message || 'Request failed';

    if (
      String(message).toLowerCase().includes('insufficient balance') ||
      String(message).toLowerCase().includes('suspended')
    ) {
      kimiUnavailable = true;
    }

    throw new Error(`Kimi API error ${response.status}: ${message}`);
  }

  const content = data.choices?.[0]?.message?.content;

  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Kimi returned an empty response.');
  }

  return content.trim();
}

// GROQ API REQUEST
async function groq(messages) {
  if (!GROQ_KEY) {
    throw new Error('GROQ_API_KEY is missing.');
  }

  if (groqUnavailable) {
    throw new Error('Groq is unavailable.');
  }

  const response = await fetch(
    'https://api.groq.com/openai/v1/chat/completions',
    {
      method: 'POST',
      signal: AbortSignal.timeout(90000),

      headers: {
        Authorization: `Bearer ${GROQ_KEY}`,
        'Content-Type': 'application/json'
      },

      body: JSON.stringify({
        model: GROQ_MODEL,
        messages,
        temperature: 0.7,
        max_completion_tokens: 6000
      })
    }
  );

  const raw = await response.text();

  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('Groq returned an invalid response.');
  }

  if (!response.ok) {
    throw new Error(
      `Groq API error ${response.status}: ${
        data.error?.message || 'Request failed'
      }`
    );
  }

  const content = data.choices?.[0]?.message?.content;

  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Groq returned an empty response.');
  }

  return content.trim();
}

// PRIMARY AI WITH OPTIONAL KIMI BACKUP
async function aiRequest(messages) {
  if (GROQ_KEY && !groqUnavailable) {
    try {
      return await groq(messages);
    } catch (error) {
      groqUnavailable = true;
      console.log('Groq unavailable:', error.message);
    }
  }

  if (ENABLE_KIMI_FALLBACK && KEY && !kimiUnavailable) {
    try {
      return await kimi(messages);
    } catch (error) {
      console.log('Kimi fallback unavailable:', error.message);
    }
  }

  throw new Error('AI unavailable. Using backup question bank.');
}

// GENERATE MODERATELY CHALLENGING COURSE QUESTIONS
async function generateQuestions(subject, count, extraAvoid = []) {
  const subtopics = getSubtopics(subject);

  if (!subtopics.length) {
    throw new Error('No subtopics found for ' + subject);
  }

  const focus = shuffle(subtopics).slice(
    0,
    Math.min(
      subtopics.length,
      Math.max(4, Math.ceil(count / 2) + 2)
    )
  );

  const previous = [
    ...(SEEN[subject] || []).slice(-100),
    ...extraAvoid
  ];

  const avoidText = previous
    .map(q => '- ' + String(q).slice(0, 160))
    .join('\n');

  const prompt = `
You are creating a university examination practice quiz.

SELECTED COURSE: ${subject}

OFFICIAL COURSE CONTENT:
${TOPICS[subject]}

SUBTOPICS TO FOCUS ON THIS ROUND:
${focus.join('\n')}

Generate exactly ${count} multiple-choice questions.

STRICT COURSE RULES:
1. Every question must test something directly taught in the selected course.
2. Do not introduce topics from another course or unrelated general knowledge.
3. Use only the supplied syllabus and focus subtopics.
4. Questions should test understanding and application, with simple calculations,
   tracing or short scenarios only where appropriate to the syllabus.
5. Do not go beyond what a first-year student would reasonably learn from this syllabus.

ANTI-REPETITION RULES:
1. Do not repeat any earlier question.
2. Do not merely change names, numbers or wording from an earlier question.
3. Avoid testing exactly the same learning point as a previous question.
4. Explore different examples and different parts of the syllabus.

PREVIOUSLY USED QUESTIONS:
${avoidText || 'No previous questions supplied.'}

QUESTION QUALITY:
- Suitable for first-year Nigerian university students.
- Moderately challenging: not too easy, but not unnecessarily difficult.
- Use clear, natural wording and familiar examples.
- Avoid confusing wording, trick questions and obscure facts.
- Exactly four options and exactly one correct answer.
- No "all of the above" or "none of the above".
- Keep each question under 40 words.
- Include a short, accurate explanation.
- Do not mention the course code in the question.

Return ONLY a valid JSON array:
[
  {
    "q": "Question text",
    "o": ["Option A", "Option B", "Option C", "Option D"],
    "a": 0,
    "e": "Short explanation"
  }
]

The answer index must be 0, 1, 2 or 3.
Do not include Markdown or text outside the JSON array.
`;

  const output = await aiRequest([
    {
      role: 'system',
      content: 'You are a careful university lecturer and examination question setter. Follow the supplied course syllabus exactly. Return valid JSON only.'
    },
    {
      role: 'user',
      content: prompt
    }
  ]);

  const parsed = extractJSON(output);
  const questions = clean(parsed);

  if (!questions.length) {
    throw new Error('The AI did not produce valid questions.');
  }

  return questions;
}

// SECOND-PASS COURSE RELEVANCE CHECK
async function validateQuestions(subject, questions) {
  if (!questions.length) return [];

  const prompt = `
You are an independent university examination moderator.

Check whether each question belongs strictly to the selected course.

COURSE: ${subject}

OFFICIAL COURSE SYLLABUS:
${TOPICS[subject]}

QUESTIONS:
${JSON.stringify(
  questions.map((q, index) => ({
    id: index,
    question: q.q,
    options: q.o,
    correctAnswer: q.o[q.a],
    explanation: q.e
  }))
)}

For each question:
- Accept only if it directly tests a topic in this exact syllabus.
- Reject if it tests another course or introduces material outside the syllabus.
- Reject if its correct answer is incorrect or ambiguous.
- Reject if the question is unclear.

Return ONLY JSON in this exact format:
{"valid":[0,2,3]}

Include only IDs of questions that pass ALL checks.
Do not explain your decision.
`;

  const output = await aiRequest([
    {
      role: 'system',
      content: 'You are a strict course-syllabus examiner. Reject questions that do not clearly belong to the supplied syllabus. Return valid JSON only.'
    },
    {
      role: 'user',
      content: prompt
    }
  ]);

  const result = extractJSON(output);

  if (!result || !Array.isArray(result.valid)) {
    throw new Error('AI course validation returned an invalid result.');
  }

  const validIds = new Set(
    result.valid.filter(
      id =>
        Number.isInteger(id) &&
        id >= 0 &&
        id < questions.length
    )
  );

  return questions.filter((q, index) =>
    validIds.has(index)
  );
}

// REMOVE REPEATED QUESTIONS
function removeDuplicates(subject, questions, selected = []) {
  const previous = SEEN[subject] || [];
  const accepted = [];

  for (const question of questions) {
    const repeatedBefore = previous.some(old =>
      similar(old, question.q)
    );

    const repeatedNow = [
      ...selected,
      ...accepted
    ].some(old =>
      similar(old.q, question.q)
    );

    if (!repeatedBefore && !repeatedNow) {
      accepted.push(question);
    }
  }

  return accepted;
}

// BUILD THE QUIZ
async function build(subjects, count) {
  const parts = await Promise.all(
    subjects.map(async (subject, index) => {
      const needed =
        Math.floor(count / subjects.length) +
        (index < count % subjects.length ? 1 : 0);

      if (!needed) return [];

      let questions = [];

      // TRY AI GENERATION FIRST
      if (
        (GROQ_KEY && !groqUnavailable) ||
        (ENABLE_KIMI_FALLBACK && KEY && !kimiUnavailable)
      ) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          if (questions.length >= needed) break;

          const remaining = needed - questions.length;
          const amount = Math.min(remaining + 5, 28);

          try {
            console.log(
              `AI: generating ${subject} questions (attempt ${attempt})...`
            );

            const generated = await generateQuestions(
              subject,
              amount,
              questions.map(q => q.q)
            );

            const fresh = removeDuplicates(
              subject,
              generated,
              questions
            );

            console.log(
              `${subject}: ${fresh.length} new questions before course review.`
            );

            const verified = await validateQuestions(
              subject,
              fresh
            );

            const approved = removeDuplicates(
              subject,
              verified,
              questions
            );

            questions = questions.concat(approved);

            console.log(
              `${subject}: ${approved.length} questions passed course review.`
            );

          } catch (error) {
            console.log(
              `AI generation failed for ${subject}:`,
              error.message
            );

            if (groqUnavailable && !ENABLE_KIMI_FALLBACK) {
              console.log(
                'AI unavailable. Switching to backup questions.'
              );
              break;
            }
          }
        }
      }

      // USE ONLY PREVIOUSLY UNUSED BACKUP QUESTIONS
      if (questions.length < needed) {
        console.log(
          `${subject}: checking unused backup questions...`
        );

        const backup = shuffle(
          BANK.filter(q =>
            q &&
            q.s === subject &&
            typeof q.q === 'string'
          )
        );

        for (const question of backup) {
          if (questions.length >= needed) break;

          const repeated = (SEEN[subject] || []).some(old =>
            similar(old, question.q)
          );

          const repeatedNow = questions.some(old =>
            similar(old.q, question.q)
          );

          if (!repeated && !repeatedNow) {
            const valid = clean([question]);

            if (valid.length) {
              questions.push(valid[0]);
            }
          }
        }
      }

      questions = questions.slice(0, needed);

      remember(subject, questions);

      console.log(
        `${subject}: ${questions.length}/${needed} fresh questions ready.`
      );

      return questions;
    })
  );

  return shuffle(parts.flat());
}

// NEXT QUESTION
function next(r) {
  clearTimeout(r.timer);

  r.i++;

  const q = r.qs[r.i];

  if (!q) {
    r.state = 'end';

    return io.to(r.code).emit('end', {
      board: board(r).map(({ name, score }) => ({
        name,
        score
      }))
    });
  }

  r.state = 'q';
  r.t0 = Date.now();

  Object.values(r.players).forEach(p => {
    p.a = undefined;
    p.t = undefined;
  });

  io.to(r.code).emit('q', {
    i: r.i,
    n: r.qs.length,
    text: q.q,
    opts: q.o,
    secs: r.secs
  });

  r.timer = setTimeout(
    () => reveal(r),
    r.secs * 1000 + 400
  );
}

// REVEAL ANSWERS
function reveal(r) {
  if (r.state !== 'q') return;

  r.state = 'r';
  clearTimeout(r.timer);

  const q = r.qs[r.i];

  for (const p of Object.values(r.players)) {
    p.ok = p.a === q.a;

    p.pts = p.ok
      ? Math.round(
          500 +
          500 * Math.max(
            0,
            1 - (p.t - r.t0) / (r.secs * 1000)
          )
        )
      : 0;

    p.score += p.pts;
  }

  const b = board(r);
  const last = r.i === r.qs.length - 1;

  for (const [id, p] of Object.entries(r.players)) {
    io.to(id).emit('result', {
      ok: p.ok,
      pts: p.pts,
      score: p.score,
      rank: b.findIndex(x => x.id === id) + 1,
      skip: p.a === undefined,
      right: 'ABCD'[q.a] + '. ' + q.o[q.a],
      wait: GAP,
      last
    });
  }

  io.to(r.host).emit('reveal', {
    a: q.a,
    e: q.e,
    top: b.slice(0, 5).map(({ name, score }) => ({
      name,
      score
    })),
    last,
    wait: GAP
  });

  r.timer = setTimeout(
    () => next(r),
    GAP * 1000
  );
}

// MULTIPLAYER SOCKET EVENTS
io.on('connection', socket => {

  // CREATE GAME
  socket.on('create', async (c, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};

    try {
      c = c || {};

      if (
        process.env.HOST_PASSWORD &&
        c.password !== process.env.HOST_PASSWORD
      ) {
        return reply({ err: 'Wrong host password.' });
      }

      const subjects = [...new Set(
        (Array.isArray(c.subjects) ? c.subjects : [])
          .filter(s => TOPICS[s])
      )];

      if (!subjects.length) {
        subjects.push(...Object.keys(TOPICS));
      }

      const count = Math.min(
        Math.max(Math.floor(+c.count) || 10, 1),
        50
      );

      const secs = Math.min(
        Math.max(Math.floor(+c.secs) || 30, 10),
        120
      );

      const qs = await build(subjects, count);

      if (!qs.length) {
        return reply({
          err: 'No fresh questions are available. Please try again.'
        });
      }

      let code;

      do {
        code = String(
          1000 + Math.floor(Math.random() * 9000)
        );
      } while (rooms[code]);

      rooms[code] = {
        code,
        host: socket.id,
        qs,
        secs,
        i: -1,
        state: 'lobby',
        players: {}
      };

      socket.join(code);
      socket.data.code = code;

      const url = `${BASE}/play.html?code=${code}`;

      reply({
        code,
        url,
        base: BASE,
        qr: await QR.toDataURL(url, {
          width: 300,
          margin: 1
        }),
        count: qs.length,
        secs
      });

    } catch (e) {
      console.log('Create game failed:', e);

      reply({
        err: 'Something went wrong. Check the server terminal and try again.'
      });
    }
  });

  // JOIN GAME
  socket.on('join', (d, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    d = d || {};

    const code = String(d.code || '').trim();
    const r = rooms[code];

    const name = String(d.name || '')
      .trim()
      .slice(0, 20);

    if (!r) {
      return reply({ err: 'Game code not found.' });
    }

    if (!name) {
      return reply({ err: 'Enter your name.' });
    }

    const old = Object.entries(r.players).find(
      ([id, p]) =>
        (d.tok && p.tok === d.tok) ||
        p.name.toLowerCase() === name.toLowerCase()
    );

    if (old) {
      const [oldId, player] = old;

      if (
        !(d.tok && player.tok === d.tok) &&
        !player.off
      ) {
        return reply({ err: 'That name is taken.' });
      }

      delete r.players[oldId];

      player.off = false;
      r.players[socket.id] = player;

      socket.join(r.code);
      socket.data.code = r.code;

      reply({ ok: 1, rejoin: 1 });

      if (r.state === 'q' && player.a === undefined) {
        const q = r.qs[r.i];

        socket.emit('q', {
          i: r.i,
          n: r.qs.length,
          text: q.q,
          opts: q.o,
          secs: Math.max(
            1,
            Math.round(
              r.secs - (Date.now() - r.t0) / 1000
            )
          )
        });
      }

      return;
    }

    if (r.state !== 'lobby') {
      return reply({
        err: 'This game has already started.'
      });
    }

    r.players[socket.id] = {
      name,
      score: 0,
      tok: typeof d.tok === 'string' ? d.tok.slice(0, 100) : undefined
    };

    socket.join(r.code);
    socket.data.code = r.code;

    io.to(r.host).emit('players', names(r));

    reply({ ok: 1 });
  });

  // START GAME
  socket.on('start', () => {
    const r = rooms[socket.data.code];

    if (
      r &&
      r.host === socket.id &&
      r.state === 'lobby' &&
      Object.keys(r.players).length
    ) {
      next(r);
    }
  });

  // ANSWER QUESTION
  socket.on('answer', i => {
    const r = rooms[socket.data.code];
    const p = r && r.players[socket.id];

    if (
      !p ||
      r.state !== 'q' ||
      p.a !== undefined ||
      !Number.isInteger(i) ||
      i < 0 ||
      i > 3
    ) {
      return;
    }

    p.a = i;
    p.t = Date.now();

    const players = Object.values(r.players)
      .filter(x => !x.off);

    io.to(r.host).emit(
      'count',
      players.filter(x => x.a !== undefined).length,
      players.length
    );

    if (
      players.length &&
      players.every(x => x.a !== undefined)
    ) {
      reveal(r);
    }
  });

  // DISCONNECT
  socket.on('disconnect', () => {
    const r = rooms[socket.data.code];

    if (!r) return;

    if (r.host === socket.id) {
      clearTimeout(r.timer);

      io.to(r.code).emit('closed');

      delete rooms[r.code];

    } else if (r.players[socket.id]) {

      if (r.state === 'lobby') {
        delete r.players[socket.id];

        io.to(r.host).emit('players', names(r));

      } else {
        r.players[socket.id].off = true;
      }
    }
  });

});

// START SERVER
srv.listen(PORT, () => {
  console.log('====================================');
  console.log('QUIZ SERVER STARTED');
  console.log('Address:', BASE);
  console.log('Primary AI provider: Groq');
  console.log('Groq model:', GROQ_MODEL);
  console.log('Groq questions:', GROQ_KEY ? 'CONFIGURED' : 'OFF');
  console.log('Kimi fallback:', ENABLE_KIMI_FALLBACK && KEY ? 'ENABLED' : 'OFF');
  console.log(
    'AI questions:',
    GROQ_KEY || (ENABLE_KIMI_FALLBACK && KEY) ? 'ON' : 'OFF'
  );
  console.log('Course checking: ON');
  console.log('Duplicate checking: ON');
  console.log('====================================');
});
