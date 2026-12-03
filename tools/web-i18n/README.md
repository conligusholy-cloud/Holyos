# Jazykové verze webu výroby (bestseries.cz)

Zdroj je **čeština** v `web-vyroba/index.html`. Ostatní jazyky (en, de, es, pl, sq, pt) se z něj generují do `web-vyroba/<jazyk>/index.html`.
Tyto vygenerované soubory se needitují ručně, přepíšou se při dalším sestavení.

Po každé změně textu v `web-vyroba/index.html`:

```powershell
cd "C:\Users\Tomáš\Projekty\Výroba\Výroba\tools\web-i18n"
npm install            # jen poprvé
node build.js --extract   # aktualizuje catalog.json (nové/změněné české texty)
node build.js             # vygeneruje jazykové verze; vypíše texty, které ještě nemají překlad
```

Nové nebo změněné české texty je nutné doplnit do `translations/<jazyk>.json` (klíč = `id` z `catalog.json`). Bez překladu se v dané verzi zobrazí hlášení a text zůstane česky.

Server (`web-vyroba/server.js`) nový návštěvník dostane jazyk podle prohlížeče; ruční volba se pamatuje v cookie `bs_lang`.
