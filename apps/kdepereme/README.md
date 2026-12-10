# Kde pereme — kdepereme.cz

Veřejný web sítě samoobslužných prádelen pro zákazníky. Samostatná Railway služba,
oddělená od HolyOS. **Vlastní databázi nemá** — obsah (provozovny, ceník, FAQ, texty,
kontakt) se spravuje v HolyOS v modulu **🧼 Kde pereme** (skupina Soukromé) a tenhle
server si ho bere přes servisní JWT.

## Co na webu je

- `/` — úvod: co prádlomat umí, čísla (20 kg / 30 min), co musíte vědět, ceník, recenze, časté dotazy
- `/provozovny` — mapa (Leaflet + OpenStreetMap) a seznam po městech, s hledáním
- `/cenik`, `/faq`, `/kontakt`, `/media`
- `/sitemap.xml`, `/robots.txt` — kanonické adresy, Organization a FAQPage v JSON-LD

Staré adresy původního webu (`/cs/map/`, `/cs/faq/`, `/cs/pricing/`, `/cs/press/`,
`/cs/contact/`) se trvale přesměrovávají na nové, aby odkazy zvenčí nepadaly do 404.

## Odolnost proti výpadku

Obsah má tři vrstvy: paměťová cache (60 s), poslední úspěšná odpověď uložená na disk
a zabudovaný nouzový obsah. Když HolyOS zrovna nasazuje, web se vykreslí dál.
`/api/health` ukáže, ze které vrstvy se právě čte.

## Nasazení (jednou)

1. **Railway → New Service → GitHub repo** (stejné repo jako HolyOS)
   - Settings → **Root Directory**: `apps/kdepereme`
   - Build i start command se vezmou z `railway.json` (Dockerfile, `node server.js`)
2. **Variables** služby:
   - `KP_SSO_SECRET` = dlouhý náhodný řetězec (**stejný dej i do HolyOS**)
   - `HOLYOS_URL` = `https://app.holyos.cz`
   - `PUBLIC_URL` = `https://www.kdepereme.cz`
   - volitelně `KP_CACHE_S` = jak dlouho držet obsah v paměti (výchozí 60 s)
3. **Doména**: Settings → Networking → Custom Domain `www.kdepereme.cz` (+ `kdepereme.cz`).
   Ve WEDOSu u domény přepsat DNS na Railway cíl. Server si pak sám přesměruje
   variantu bez `www` na tu s `www` (podle `PUBLIC_URL`).
4. **HolyOS** (služba HolyOS → Variables, pak redeploy): `KP_SSO_SECRET` = tentýž řetězec.

Bez `KP_SSO_SECRET` web naběhne, ale ukáže jen nouzový obsah bez provozoven.
