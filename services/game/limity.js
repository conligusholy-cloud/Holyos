// Laundromat Tycoon — meze, které musí znát server na víc místech.
//
// STAV_MAX stálo dřív jen v routě, která stav ukládá. Jenže o totéž číslo se
// opírá i diagnostika hráče („vejde se jeho hra ještě do stropu?") a dvě kopie
// téhož čísla se dřív nebo později rozejdou — a pak se v administraci tvrdí
// něco jiného, než co server při ukládání doopravdy dělá.
//
// Strop je pojistka proti nesmyslu, ne proti velké síti. Když ho hráč
// přeroste, server každé uložení odmítne (413) — a protože se velikost
// kontroluje dřív než shoda verzí, hra se ani nedozví, že jinde existuje
// novější stav. Dvě zařízení se pak nemají jak srovnat.
const STAV_MAX = 3000000;

// Kolik ze stavu se do stropu počítá.
//
// Prozkoumaná města (`areas`) nejsou data hráče. Hra si je stáhla od nás a od
// té doby se nemění — posílá je proto jen při změně a jindy místo nich pošle
// značku, kterou si server doplní z toho, co už má uložené. Jenže do velikosti
// se dřív počítala i ta doplněná města, a u velké sítě dělají dvě třetiny
// stavu. Hráč tak narazil na strop kvůli NAŠIM vlastním datům.
//
// Petulak s.r.o.: 2 928 kB při stropu 2 930 kB, z toho 1 918 kB byla města.
// Jeho hra se osm dní neuložila ani jednou — a protože se velikost
// kontrolovala dřív než shoda verzí, nedozvěděla se ani to, že jinde existuje
// novější stav. Na notebooku a na telefonu mu tak běžely dvě nezávislé hry.
// Bez měst má jeho stav 1 010 kB, tedy třetinu stropu.
function velikostStavu(st) {
  if (!st || typeof st !== 'object') return 0;
  const bez = {};
  for (const k in st) {
    if (k !== 'areas' && Object.prototype.hasOwnProperty.call(st, k)) bez[k] = st[k];
  }
  return JSON.stringify(bez).length;
}

module.exports = { STAV_MAX, velikostStavu };
