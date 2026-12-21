# HIai — Household Inventory

> **Status:** the database is already set up (82 items loaded) and `config.js` is filled in.
> What's left: **set the PIN** (step 1.4–1.5, run only the `hi_set_pin` line) and **upload to Cloudflare Pages** (step 3).

Your household list as a website: no sign-in, just a household PIN.
Hosted on Cloudflare Pages, with the data in Supabase. Both are free.

## What's in this folder

| File | What it is |
|---|---|
| `index.html` | The app |
| `config.js` | Your Supabase URL + public key. **You edit this one.** |
| `supabase-setup.sql` | Creates the database, the PIN protection and your current 82 items |
| `supabase.js` | Supabase library (bundled, so the app doesn't depend on a CDN) |
| `manifest.webmanifest`, `icon-*.png`, `apple-touch-icon.png` | Home-screen app icon |
| `_headers` | Security headers for Cloudflare Pages |
| `functions/api/scan.js` | Server side of 📷 scanning: checks the PIN, asks Claude to read the photo |

---

## 1. Create the database (Supabase, ~10 min)

1. Go to **supabase.com** → sign in → **New project**.
   - Name: `hiai`
   - Region: **Southeast Asia (Singapore)**, the closest to the Philippines
   - Set a database password and save it in your password manager. The app doesn't use it.
2. When the project is ready: **SQL Editor** → **New query**.
3. Open `supabase-setup.sql`, copy all of it, and paste it in.
4. Scroll to the **last line** and change the PIN:
   ```sql
   select public.hi_set_pin('YOUR-PIN');   -- e.g. '504731'
   ```
   Use **6 to 8 digits**. Not a birthday, not 123456.
5. Click **Run**. You should see *Success*.
   If you see "the PIN must be 6 to 8 digits", fix that line and run the whole script again. Running it again is safe and won't duplicate items.
6. Go to **Project Settings → API Keys** (older dashboards: **Settings → API**) and copy:
   - **Project URL**: `https://xxxx.supabase.co`
   - **anon / publishable key**: starts with `eyJ…` or `sb_publishable_…`

   ⚠️ **Never** copy the `service_role` / secret key into the app or into a chat.

## 2. Connect the app

Open `config.js` and paste in your two values:

```js
window.HIAI_CONFIG = {
  supabaseUrl: 'https://xxxx.supabase.co',
  supabaseKey: 'sb_publishable_…'
};
```

## 3. Put it online (Cloudflare Pages, ~5 min)

1. **dash.cloudflare.com** → **Workers & Pages** → **Create** → **Pages** → **Upload assets**.
2. Project name: `hiai` (or anything you like). Your site will be at `https://<name>.pages.dev`.
3. Drag the **whole folder** (all files) in → **Deploy**.

To update the app later, upload the folder again (**Create new deployment**).
If you'd rather use GitHub: push this folder to a **private** repo and connect it in Pages. No build command is needed; the output directory is the repo root.

## 4. Put it on everyone's phone

1. Open the `pages.dev` link and enter the PIN. Leave **Remember on this phone** ticked.
2. Add it to the home screen:
   - **iPhone (Safari):** Share → **Add to Home Screen**
   - **Android (Chrome):** ⋮ → **Add to Home screen** / **Install app**
3. Send the link to your family, and tell them the PIN **in person or by phone**, not in the same message as the link.

---

## 📷 Scanning products and receipts

Tap **📷** next to **+ Add** (or **⋯ → Scan product or receipt**).

- **Product:** take one photo of the product, label facing you. Include the expiry date if it's printed. HIai recognises it, **matches it to what's already on your list**, and asks how many. Pick **Add to stock** (bought more) or **Set exact count** (counted the shelf).
- **Receipt:** take one photo per section of a long receipt, top to bottom, overlapping a little (up to 5). HIai reads every product line, skips totals and discounts, and **merges each product into the item already on your list**. Only products you don't have yet become new items.
- **Expiry dates by photo:** tap **📷** next to any expiry date (in Add, Edit, or on a scan's review screen) and photograph the date printed on the package. HIai fills it in. If the date could be read two ways (e.g. 12/05/2027 = 12 May or 5 Dec), it shows both and you tap the right one.
- **Expiry alert:** a small red/amber bar at the top shows how many items are expired or expire within **2 months** (red when expired or within a week, amber otherwise), and stays visible while you scroll. Tap **View** to jump to them. On phones where HIai is installed to the home screen, the app icon may also show the count.
- **Nothing saves until you press Save.** On the review screen you can rename, change the quantity, set an expiry date, untick a line, or tap **🔗 Merge** when HIai spots a near-identical item already on your list.

### Switching scanning on (one time, ~2 min) — free

Scanning uses **Cloudflare Workers AI**, which is included free in your Cloudflare account (a daily allowance, reset every day at 8:00 AM Manila time). On the Workers **Free** plan nothing is ever charged: if the day's allowance runs out, scanning just pauses until the next morning, and everything else in HIai keeps working.

1. Cloudflare → Workers & Pages → **hiai** → **Settings** → **Bindings** → **Add** → **Workers AI**.
2. Variable name: `AI` → **Save**.
3. **Deployments** → latest deployment → **⋯ → Retry deployment**.

The scan only runs after the household PIN is checked, so people without the PIN can't use up your allowance. Photos are read by the model and not kept. Optional: a variable `HIAI_MODEL` picks a different Workers AI vision model.

## Everyday use

- **Used something:** tap **−**. **Restocked:** tap **+**. Everyone's phone updates within a second or two.
- **Edit name, category, expiry or icon:** tap the item.
- **After shopping:** send Claude a photo of the receipt. Claude replies with ready-to-paste lines, and you go to **⋯ → Paste from receipt** → paste → **Check** → **Add**.
  Paste format, one item per line: `name, quantity, category`. Quantity and category are optional.
  ```
  Century Tuna Flakes in Oil 180g, 3
  2 x Tofu
  Jasmine Rice 5kg, 1, Pantry
  ```
  A name already on the list adds to its count. A new name becomes a new item.

## Security, in plain words

- The website and its key are public; **the PIN is what protects the list.** The database refuses every read and write without the right PIN.
- **10 wrong PINs in a row lock the list for 10 minutes** for everyone, which stops guessing.
- **To change the PIN** (e.g. if it leaks): in the Supabase SQL Editor, run
  ```sql
  select public.hi_set_pin('NEW-PIN');
  ```
  Everyone will be asked for the new PIN the next time the app talks to the database.
- **To lock a lost phone out:** change the PIN as above.
- **On one phone:** ⋯ → **Lock and forget PIN on this phone**.

## Good to know

- **Free Supabase projects pause after about a week with no use.** Daily family use keeps it awake. If it ever pauses, open the Supabase dashboard and click **Restore project**; your data is kept.
- **Free Supabase has no automatic backups.** Once a month, tap **⋯ → Download backup**. It saves a spreadsheet of the whole list.
- If the app says **"Setup needed"**, `config.js` still has the placeholder values.
- If it says **"No PIN is set yet"**, the last line of the SQL script didn't run.
