// The one serverless function. Receives the register form (multipart, with CV)
// and the contact form (type=contact), writes a row to Airtable, uploads the CV
// to the attachment field. AIRTABLE_TOKEN and AIRTABLE_BASE_ID live in Vercel
// env vars, never in the page.

const TEACHERS_TABLE = 'tbltToMNEkrfbqDzV';
const CV_FIELD = 'fldtNA81eWUzA4sAk';
const MESSAGES_TABLE = 'Messages';
// Vercel caps request bodies at 4.5MB, so the real ceiling is 4MB, not the 5MB in the brief.
const MAX_CV_BYTES = 4 * 1024 * 1024;
const CV_TYPES = { pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };

// field name in the form -> field name in Airtable Teachers table
const FIELD_MAP = {
  name: 'Name',
  email: 'Email',
  mobile: 'Mobile',
  contact: 'Preferred contact',
  location: 'Where you live now',
  visa: 'Citizenship or visa status',
  registration: 'Registration status',
  level: 'Level',
  subjects: 'Subjects or year levels',
  start: 'Earliest start',
};

// light per-instance rate limit: 5 submissions per IP per 10 minutes
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const windowStart = now - 10 * 60 * 1000;
  const list = (hits.get(ip) || []).filter((t) => t > windowStart);
  if (list.length >= 5) return true;
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return false;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_CV_BYTES + 64 * 1024) {
        reject(new Error('too big'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseMultipart(buf, boundary) {
  const parts = [];
  const delim = Buffer.from('--' + boundary);
  let start = buf.indexOf(delim);
  if (start === -1) return parts;
  start += delim.length + 2; // past boundary + CRLF
  while (start < buf.length) {
    const end = buf.indexOf(delim, start);
    if (end === -1) break;
    const part = buf.slice(start, end - 2); // strip trailing CRLF
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const head = part.slice(0, headerEnd).toString('utf8');
      const data = part.slice(headerEnd + 4);
      const name = (/name="([^"]*)"/.exec(head) || [])[1];
      const filename = (/filename="([^"]*)"/.exec(head) || [])[1];
      if (name) parts.push({ name, filename, data });
    }
    start = end + delim.length + 2;
  }
  return parts;
}

async function airtable(path, body) {
  const res = await fetch(`https://api.airtable.com/v0/${process.env.AIRTABLE_BASE_ID}/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Airtable ${res.status}: ${await res.text()}`);
  return res.json();
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') {
    res.statusCode = 405;
    return res.end(JSON.stringify({ ok: false, error: 'POST only' }));
  }

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (rateLimited(ip)) {
    res.statusCode = 429;
    return res.end(JSON.stringify({ ok: false, error: 'Slow down a little and try again.' }));
  }

  try {
    const boundary = (/boundary=([^;]+)/.exec(req.headers['content-type'] || '') || [])[1];
    if (!boundary) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ ok: false, error: 'Expected form data.' }));
    }
    const parts = parseMultipart(await readBody(req), boundary.replace(/^"|"$/g, ''));
    const fields = {};
    let cv = null;
    for (const p of parts) {
      if (p.filename !== undefined && p.name === 'cv') {
        if (p.data.length) cv = { filename: p.filename, data: p.data };
      } else if (p.filename === undefined) {
        fields[p.name] = p.data.toString('utf8').trim();
      }
    }

    // Bot checks. The real form always sends an empty honeypot and a ts the page JS
    // set on load, so silent {ok:true} here only ever lies to a bot.
    if (fields.website) {
      console.error('bot-reject honeypot', fields.email || '');
      return res.end(JSON.stringify({ ok: true }));
    }
    const ts = Number(fields.ts || 0);
    const age = Date.now() - ts;
    if (!ts || age < 8000 || age > 72 * 60 * 60 * 1000) {
      console.error('bot-reject ts', fields.ts || 'missing', fields.email || '');
      return res.end(JSON.stringify({ ok: true }));
    }

    // shared validations
    if (fields.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ ok: false, error: 'That email doesn\'t look right.' }));
    }

    if (fields.type === 'contact') {
      if (!fields.name || !fields.message) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ ok: false, error: 'Name and message are required.' }));
      }
      await airtable(encodeURIComponent(MESSAGES_TABLE), {
        records: [{ fields: { Name: fields.name, Email: fields.email, Message: fields.message.slice(0, 5000), Received: new Date().toISOString().slice(0, 10) } }],
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    // register form
    if (!fields.name) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ ok: false, error: 'Name is required.' }));
    }
    if (cv) {
      const ext = (cv.filename.toLowerCase().split('.').pop() || '');
      if (!CV_TYPES[ext]) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ ok: false, error: 'CV must be a PDF or Word file.' }));
      }
      if (cv.data.length > MAX_CV_BYTES) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ ok: false, error: 'CV must be under 4MB.' }));
      }
      cv.contentType = CV_TYPES[ext];
    }

    const record = { Stage: 'New', Source: 'Website', 'Registered on': new Date().toISOString().slice(0, 10), 'Privacy consent': fields.consent === 'on' || fields.consent === 'true' };
    for (const [formName, atName] of Object.entries(FIELD_MAP)) {
      if (fields[formName]) record[atName] = fields[formName].slice(0, 500);
    }
    if (fields.years !== undefined && fields.years !== '' && !isNaN(Number(fields.years))) {
      record['Years teaching'] = Number(fields.years);
    }

    const created = await airtable(TEACHERS_TABLE, { records: [{ fields: record }] });
    const recordId = created.records[0].id;

    if (cv) {
      try {
        const up = await
          fetch(`https://content.airtable.com/v0/${process.env.AIRTABLE_BASE_ID}/${recordId}/${CV_FIELD}/uploadAttachment`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ contentType: cv.contentType, file: cv.data.toString('base64'), filename: cv.filename }),
          });
        if (!up.ok) console.error('CV upload failed', up.status, await up.text());
      } catch (e) {
        console.error('CV upload failed', e); // row exists; the team can chase the CV by email
      }
    }

    return res.end(JSON.stringify({ ok: true }));
  } catch (e) {
    console.error(e);
    res.statusCode = 500;
    return res.end(JSON.stringify({ ok: false, error: 'Something broke on our side. Email admin@teachmelbourne.ie.' }));
  }
};
