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

module.exports = { STAV_MAX };
