// HIai scan: reads a product photo or receipt photos with Claude and returns
// items for the app to show in a review screen. Nothing is saved here: the
// person confirms every item in the app first.
//
// Needs one secret in Cloudflare Pages → hiai → Settings → Variables and Secrets:
//   ANTHROPIC_API_KEY   (type: Secret)
// Optional:
//   HIAI_MODEL          (default claude-sonnet-5-5)

const SUPABASE_URL = 'https://ekmcatfcgvkrlvxhsmqe.supabase.co';
const SUPABASE_KEY = 'sb_publishable_oUOZkN1Vt-tP1s9ZzfBTSQ_IKgqWfQL'; // public key; the PIN protects the data
const CATS = ['Fridge', 'Pantry', 'Snacks & drinks', 'Household', 'Personal care & medicine', 'Pet'];
const MAX_IMAGES = 5;
const MAX_IMAGE_CHARS = 6_000_000;   // base64 characters per image (~4.5 MB)
const MAX_BODY = 20_000_000;

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'}
});

const TOOL = {
  name: 'report_items',
  description: 'Report the household products found in the photo(s).',
  input_schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: {type: 'string', description: 'Clear, readable product name: brand + product + variant + size, e.g. "Century Tuna Flakes in Oil 180g".'},
            match_id: {type: ['string', 'null'], description: 'id of the SAME product in the household list, or null if it is not on the list or you are not sure.'},
            qty: {type: 'integer', minimum: 0, description: 'Number of units.'},
            cat: {type: 'string', enum: CATS},
            exp: {type: ['string', 'null'], description: 'Expiry / best-before date as YYYY-MM-DD, only if clearly readable and unambiguous; otherwise null.'},
            confidence: {type: 'string', enum: ['high', 'medium', 'low']},
            note: {type: ['string', 'null'], description: 'Short note for the person, e.g. the raw date text if ambiguous, or "maybe the same as X". Null if nothing to say.'}
          },
          required: ['name', 'match_id', 'qty', 'cat', 'exp', 'confidence', 'note']
        }
      },
      skipped: {type: 'array', items: {type: 'string'}, description: 'Receipt lines deliberately left out (totals, discounts, loyalty card, bags…). Empty for product photos.'},
      summary: {type: 'string', description: 'One short sentence for the person, e.g. "Found 1 product" or "Read 42 items from a Waltermart receipt".'}
    },
    required: ['items', 'skipped', 'summary']
  }
};

function instructions(mode, n, known, today) {
  const list = known.map(i => `${i.id} | ${i.name} | ${i.cat}`).join('\n');
  const common = `You help a household in the Philippines keep its pantry inventory app ("HIai") up to date.
Today is ${today}. Categories: ${CATS.join(', ')}.
Items already on the household list (id | name | category):
${list || '(empty)'}

Matching: set match_id only when it is clearly the same product (same brand, same variant, same size) as a listed item. If it is similar but you are not sure, set match_id null and say "maybe the same as <name>" in note. For a match, use the listed category.
Names: write names the way the list does: readable, brand first, with size. Never invent a brand you cannot see.
Always answer by calling report_items exactly once.`;
  if (mode === 'product') return `${common}

The photo shows one product (sometimes a few units of it, occasionally a few different products) that the person wants to add or count.
- Identify each distinct product. qty = how many identical units are clearly visible (at least 1).
- exp: read the expiry / best-before / "EXP" / "BB" date only if it is clearly printed. Convert to YYYY-MM-DD. If the day and month could be swapped (e.g. 05/06/27 with no hint), set exp null and put the raw text in note. If no date is visible, exp null and note null.
- confidence low if the product is blurry, cut off or you are guessing.
- skipped: [].`;
  return `${common}

The ${n > 1 ? `${n} photos are consecutive sections of ONE receipt, top to bottom. They may overlap: a line that appears at the bottom of one photo and the top of the next is ONE line, count it once.` : 'photo is a shopping receipt.'}
- Return every purchased product line. Leave out totals, subtotals, VAT, discounts, change, payment, loyalty or member cards, bag fees and 0.00 lines (list them in skipped).
- Expand the receipt abbreviations into real product names, e.g. "CNTRY TUNA FLNVOIL 180GR" → "Century Tuna Flakes in Oil 180g", "ZNROX BLCH" → "Zonrox Bleach".
- qty: a line like "48.00   2" under an item means 2 units. No quantity shown means 1. Items sold by weight (e.g. "0.834 KIL") count as qty 1, with the weight in the name, e.g. "Ground Pork Sirloin (0.8kg)".
- If the same product appears on several lines, combine them into one item with the total quantity.
- exp: always null (receipts don't show expiry). confidence low when the abbreviation is unclear; put the raw receipt text in note.`;
}

export async function onRequestPost({request, env}) {
  if (!env.ANTHROPIC_API_KEY) return json({ok: false, why: 'nokey'}, 503);
  if (Number(request.headers.get('content-length') || 0) > MAX_BODY) return json({ok: false, why: 'toobig'}, 413);

  let body;
  try { body = await request.json(); } catch { return json({ok: false, why: 'bad'}, 400); }
  const {pin, mode, images} = body || {};
  if (!['product', 'receipt'].includes(mode) || !Array.isArray(images) || !images.length || images.length > MAX_IMAGES) {
    return json({ok: false, why: 'bad'}, 400);
  }
  const blocks = [];
  for (const img of images) {
    const m = typeof img === 'string' && /^data:image\/(jpeg|png|webp);base64,/.exec(img.slice(0, 40));
    if (!m) return json({ok: false, why: 'bad'}, 400);
    const data = img.slice(m[0].length);
    if (data.length > MAX_IMAGE_CHARS) return json({ok: false, why: 'toobig'}, 413);
    blocks.push({type: 'image', source: {type: 'base64', media_type: 'image/' + m[1], data}});
  }

  // 1. The household PIN must be right before any photo is sent anywhere.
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
  const known = (list.items || []).map(i => ({id: i.id, name: i.name, cat: i.cat}));
  const ids = new Set(known.map(i => i.id));

  // 2. Ask Claude to read the photo(s).
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); // Manila date
  let ai;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json'},
      body: JSON.stringify({
        model: env.HIAI_MODEL || 'claude-sonnet-5-5',
        max_tokens: 8000,
        system: instructions(mode, blocks.length, known, today),
        tools: [TOOL],
        tool_choice: {type: 'tool', name: 'report_items'},
        messages: [{role: 'user', content: [...blocks, {type: 'text', text: mode === 'product' ? 'What product is this?' : 'Read this receipt.'}]}]
      })
    });
    ai = await r.json();
    if (!r.ok) {
      const t = ai && ai.error && ai.error.type;
      return json({ok: false, why: t === 'authentication_error' ? 'badkey' : t === 'rate_limit_error' || t === 'overloaded_error' ? 'busy' : 'ai'}, 502);
    }
  } catch { return json({ok: false, why: 'ai'}, 502); }

  const use = (ai.content || []).find(c => c.type === 'tool_use' && c.name === 'report_items');
  if (!use) return json({ok: false, why: 'ai'}, 502);
  const out = use.input || {};

  // 3. Clean up before handing back to the app.
  const items = (Array.isArray(out.items) ? out.items : []).slice(0, 200).map(i => ({
    name: String(i.name || '').trim().slice(0, 80),
    match_id: ids.has(i.match_id) ? i.match_id : null,
    qty: Math.max(0, Math.min(9999, Math.round(Number(i.qty) || 0))) || (mode === 'product' ? 1 : 0),
    cat: CATS.includes(i.cat) ? i.cat : 'Pantry',
    exp: /^\d{4}-\d{2}-\d{2}$/.test(i.exp || '') ? i.exp : null,
    confidence: ['high', 'medium', 'low'].includes(i.confidence) ? i.confidence : 'medium',
    note: i.note ? String(i.note).slice(0, 160) : null
  })).filter(i => i.name);

  return json({
    ok: true, mode, items,
    skipped: (Array.isArray(out.skipped) ? out.skipped : []).slice(0, 50).map(s => String(s).slice(0, 80)),
    summary: String(out.summary || '').slice(0, 200)
  });
}

export async function onRequest({request}) {
  return json({ok: false, why: 'method'}, 405);
}
