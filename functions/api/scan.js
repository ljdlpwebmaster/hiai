// HIai scan: reads a product photo or receipt photos with Cloudflare Workers AI
// (free daily allowance on the Workers Free plan — no API key, no bill) and
// returns items for the app's review screen. Nothing is saved here: the person
// confirms every item in the app first.
//
// Needs one binding in Cloudflare Pages → hiai → Settings → Bindings:
//   Workers AI, variable name: AI
// Optional variable:
//   HIAI_MODEL   (default @cf/mistralai/mistral-small-3.1-24b-instruct)

const SUPABASE_URL = 'https://ekmcatfcgvkrlvxhsmqe.supabase.co';
const SUPABASE_KEY = 'sb_publishable_oUOZkN1Vt-tP1s9ZzfBTSQ_IKgqWfQL'; // public key; the PIN protects the data
const MODEL = '@cf/mistralai/mistral-small-3.1-24b-instruct';
const CATS = ['Fridge', 'Pantry', 'Snacks & drinks', 'Household', 'Personal care & medicine', 'Pet'];
const MAX_IMAGES = 5;
const MAX_IMAGE_CHARS = 6_000_000;
const MAX_BODY = 20_000_000;

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'}
});

// Shape the model must answer in. Empty string means "none" (simpler for guided decoding than null).
const SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: {type: 'string'},
          match_id: {type: 'string'},
          qty: {type: 'integer'},
          unit_price: {type: 'number'},
          amount: {type: 'number'},
          cat: {type: 'string', enum: CATS},
          exp: {type: 'string'},
          confidence: {type: 'string', enum: ['high', 'medium', 'low']},
          note: {type: 'string'}
        },
        required: ['name', 'match_id', 'qty', 'unit_price', 'amount', 'cat', 'exp', 'confidence', 'note']
      }
    },
    skipped: {type: 'array', items: {type: 'string'}},
    summary: {type: 'string'}
  },
  required: ['items', 'skipped', 'summary']
};

function instructions(mode, n, known, today) {
  const list = known.map(i => `${i.id} | ${i.name}`).join('\n');
  const common = `You help a household in the Philippines keep its pantry inventory app up to date.
Today is ${today}. Allowed categories: ${CATS.join(', ')}.

The household list (id | name):
${list || '(empty)'}

Reply with ONLY a JSON object, no other text:
{"items":[{"name":"","match_id":"","qty":1,"unit_price":0,"amount":0,"cat":"Pantry","exp":"","confidence":"high","note":""}],"skipped":[],"summary":""}
- name: readable product name, brand first, with size, written the way the list writes names (e.g. "Century Tuna Flakes in Oil 180g"). Never invent a brand you cannot see.
- match_id: the id from the household list when it is clearly the SAME product (same brand, variant and size). Otherwise "". If similar but unsure, use "" and write "maybe the same as <name>" in note.
- cat: one of the allowed categories. Food that must be kept cold is Fridge.
- exp: "" unless an expiry date is clearly printed (see below).
- confidence: low when blurry, cut off or guessed.
- note: "" or a short note for the person.
- summary: one short sentence, e.g. "Found 1 product."`;
  if (mode === 'product') return `${common}

The photo shows one product (sometimes several units of it, occasionally a few different products).
- One entry per distinct product. qty = how many identical units are clearly visible (at least 1).
- exp: read the EXP / expiry / best-before date only if clearly printed, as YYYY-MM-DD. If day and month could be swapped (e.g. 05/06/27 with no hint), set exp "" and put the printed text in note.
- unit_price and amount: 0.
- skipped: [].`;
  return `${common}

${n > 1 ? `The ${n} images are consecutive sections of ONE receipt, top to bottom. They may overlap: a line visible at the bottom of one image and the top of the next is ONE line, count it once.` : 'The image is a shopping receipt.'}
- One entry per purchased product. Leave out totals, subtotals, VAT, discounts, payment, change, loyalty/member card lines, bag fees and 0.00 lines; list those in skipped.
- Expand receipt abbreviations into real names, e.g. "CNTRY TUNA FLNVOIL 180GR" -> "Century Tuna Flakes in Oil 180g", "ZNROX BLCH" -> "Zonrox Bleach".
- How these receipts are laid out: each product line ends with its AMOUNT on the right (e.g. "96.00V"). When more than one unit was bought, the NEXT line (indented, no product name) shows "UNIT_PRICE  QTY", e.g. "48.00   2" — that line belongs to the product ABOVE it. Lines like "11012642 CHAM" are internal codes: ignore them.
- For every product copy the numbers exactly as printed: amount = the amount on the product's line; unit_price = the price on the line just below it, or 0 if there is no such line. qty = the quantity on that line below, or 1 if there is none. Sold by weight (e.g. "359.00 0.834KIL"): unit_price = the per-kg price, qty 1, and put the weight in the name.
- Same product on several lines: one entry with the total qty.
- exp: always "". confidence low when an abbreviation is unclear; put the receipt text in note.`;
}

function parseAnswer(res) {
  let r = res && (res.response ?? res.result ?? res);
  if (r && typeof r === 'object' && Array.isArray(r.items)) return r;
  if (r && typeof r === 'object' && r.choices) r = r.choices[0]?.message?.content;
  if (typeof r !== 'string') return null;
  const a = r.indexOf('{'), b = r.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(r.slice(a, b + 1)); } catch { return null; }
}

export async function onRequestPost({request, env}) {
  if (!env.AI) return json({ok: false, why: 'nokey'}, 503);
  if (Number(request.headers.get('content-length') || 0) > MAX_BODY) return json({ok: false, why: 'toobig'}, 413);

  let body;
  try { body = await request.json(); } catch { return json({ok: false, why: 'bad'}, 400); }
  const {pin, mode, images} = body || {};
  if (!['product', 'receipt'].includes(mode) || !Array.isArray(images) || !images.length || images.length > MAX_IMAGES) {
    return json({ok: false, why: 'bad'}, 400);
  }
  for (const img of images) {
    if (typeof img !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(img.slice(0, 40))) return json({ok: false, why: 'bad'}, 400);
    if (img.length > MAX_IMAGE_CHARS) return json({ok: false, why: 'toobig'}, 413);
  }

  // 1. The household PIN must be right before any photo is processed.
  let list;
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/hi_list`, {
      method: 'POST',
      headers: {apikey: SUPABASE_KEY, 'content-type': 'application/json'},
      body: JSON.stringify({p_pin: String(pin ?? '')})
    });
    list = await r.json();
  } catch { return json({ok: false, why: 'db'}, 502); }
  if (!list || list.ok !== true) return json({ok: false, why: (list && list.why) || 'wrong'}, 401);
  const known = (list.items || []).map(i => ({id: i.id, name: i.name}));
  const ids = new Set(known.map(i => i.id));

  // 2. Ask the model to read the photo(s).
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); // Manila date
  const messages = [
    {role: 'system', content: instructions(mode, images.length, known, today)},
    {role: 'user', content: [
      {type: 'text', text: mode === 'product' ? 'What product is this? Answer with the JSON object only.' : 'Read this receipt. Answer with the JSON object only.'},
      ...images.map(url => ({type: 'image_url', image_url: {url}}))
    ]}
  ];
  const model = env.HIAI_MODEL || MODEL;
  let out = null, lastErr = '';
  for (const extra of [{guided_json: SCHEMA}, {}]) {          // try schema-guided first, then plain
    try {
      const res = await env.AI.run(model, {messages, max_tokens: 4096, temperature: 0.1, ...extra});
      out = parseAnswer(res);
      if (out && Array.isArray(out.items)) break;
      lastErr = 'unreadable answer';
    } catch (e) {
      lastErr = String(e && e.message || e);
      if (/neuron|daily|quota|limit|4006|capacity/i.test(lastErr)) return json({ok: false, why: 'quota'}, 429);
    }
  }
  if (!out || !Array.isArray(out.items)) return json({ok: false, why: 'ai', detail: lastErr.slice(0, 200)}, 502);

  // 3. Clean up before handing back to the app.
  const norm = t => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const byName = new Map(known.map(i => [norm(i.name), i.id]));
  const nameOf = new Map(known.map(i => [i.id, i.name]));
  const sizes = t => new Set((norm(t).match(/\d+(?:\.\d+)?\s?(?:ml|l|kg|g|gr|grams?|s|pcs?|ply)\b/g) || []).map(x => x.replace(/\s/g, '').replace(/gr(ams?)?$|grams?$/, 'g')));
  const words = t => new Set(norm(t).replace(/[^a-z0-9. ]/g, ' ').split(' ').filter(w => w.length > 1));
  function checkMatch(name, id) {
    const exact = byName.get(norm(name));
    if (exact) return {id: exact};                                   // same name as a listed item: always that one
    if (!ids.has(id)) return {id: null};
    const other = nameOf.get(id), a = sizes(name), b = sizes(other);
    const sizeClash = a.size && b.size && ![...a].some(x => b.has(x));
    const wa = words(name), wb = words(other); let n = 0; wa.forEach(w => { if (wb.has(w)) n++; });
    const sim = wa.size + wb.size ? 2 * n / (wa.size + wb.size) : 0;
    if (sizeClash || sim < 0.4) return {id: null, note: `Maybe the same as "${other}" — check the size/variant.`};
    return {id};
  }
  function qtyOf(i) {
    const q = Math.round(Number(i.qty) || 0), price = Number(i.unit_price) || 0, amount = Number(i.amount) || 0;
    if (mode === 'receipt' && price > 0 && amount > 0) {
      const r = amount / price;                       // e.g. 96.00 / 48.00 = 2
      if (Math.abs(r - Math.round(r)) < 0.04 && Math.round(r) >= 1) return Math.round(r);
      return 1;                                        // sold by weight, e.g. 299.41 / 359.00
    }
    if (mode === 'receipt' && amount > 0 && !price) return 1;   // no quantity line printed = 1 unit
    return q;
  }
  const items = out.items.slice(0, 200).map(i => {
    const name = String(i.name || '').trim().slice(0, 80), m = checkMatch(name, i.match_id);
    return {
    name,
    match_id: m.id,
    qty: Math.max(0, Math.min(9999, qtyOf(i))) || (mode === 'product' ? 1 : 0),
    cat: CATS.includes(i.cat) ? i.cat : 'Pantry',
    exp: /^\d{4}-\d{2}-\d{2}$/.test(i.exp || '') ? i.exp : null,
    confidence: ['high', 'medium', 'low'].includes(i.confidence) ? i.confidence : 'medium',
    note: m.note || (i.note ? String(i.note).slice(0, 160) : null)
  };}).filter(i => i.name && (i.qty > 0 || mode === 'receipt'));

  return json({
    ok: true, mode, items,
    skipped: (Array.isArray(out.skipped) ? out.skipped : []).slice(0, 50).map(s => String(s).slice(0, 80)),
    summary: String(out.summary || '').slice(0, 200)
  });
}

export async function onRequest() {
  return json({ok: false, why: 'method'}, 405);
}
