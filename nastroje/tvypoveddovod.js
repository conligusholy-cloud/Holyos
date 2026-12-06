// Proč skončil nájem.
//
// Výpověď od majitele pozemku je vlastní mechanika hry — s přeplacením od
// konkurence nemá nic společného. Hráč ji dostane průměrně jednou za ~12
// herních let na stroj, vždy s jedním ze šesti důvodů, a u tří z nich se dá
// přisadit a zůstat.
//
// Potíž byla v tom, že důvod hra řekla JEN ve chvíli, kdy výpověď přišla —
// o celou výpovědní dobu dřív, než se stroj odvezl. Kdo zrovna nekoukal,
// se nakonec dočetl jen „Nájem v místě Albert skončil" a bral to jako
// přeplacení od jiného hráče.
const fs = require('fs');
const path = require('path');

const KOREN = path.join(__dirname, '..');
let chyb = 0;
function ok(co, podminka, detail) {
  console.log((podminka ? 'OK    ' : 'CHYBA ') + co + (detail ? '  ' + detail : ''));
  if (!podminka) chyb++;
}
const hra = fs.readFileSync(path.join(KOREN, 'public/compounder/game/game.js'), 'utf8');
const cs = JSON.parse(fs.readFileSync(path.join(KOREN, 'services/game/texty/cs.json'), 'utf8'));

const stehovani = hra.slice(hra.indexOf('function hlidejStehovani() {'),
  hra.indexOf('// Karta výpovědi v detailu prádlomatu.'));

ok('konec nájmu říká důvod',
  /u\.vypoved\.t \? ' ' \+ tx\('veta\.najem_skoncil_duvod', \{ p1: u\.vypoved\.t \}\)/.test(stehovani),
  '— jinak to vypadá jako přeplacení od konkurence');
ok('a řekne i to, že šlo přisadit',
  /u\.vypoved\.navyseni > 0 \? ' ' \+ tx\('hra\.slo_prisadit_a_zustat'\)/.test(stehovani),
  '— u tří z šesti důvodů se dalo zůstat za vyšší nájem');
ok('důvod se bere z té výpovědi, ne losuje znovu',
  !/VYPOVED_DUVODY/.test(stehovani),
  '— hráč by se dočetl jiný důvod, než jaký dostal');

const vypoved = hra.slice(hra.indexOf('function hlidejVypovedMajitele(dt) {'),
  hra.indexOf('// Doběhlá výpovědní doba'));
ok('výpověď si důvod ukládá k prádlomatu',
  /t: d\.t, p: d\.p,/.test(vypoved),
  '— bez toho není co na konci zopakovat');
ok('a řekne ho hned, jak přijde',
  /veta\.majitel_pozemku_dal_vypoved/.test(vypoved));

const lze = hra.slice(hra.indexOf('function lzeVypovedet(u) {'),
  hra.indexOf('function hlidejVypovedMajitele'));
ok('majitel nevypoví vázanou smlouvu',
  /c\.vazano_do && new Date\(c\.vazano_do\)\.getTime\(\) > Date\.now\(\)/.test(lze));
ok('ani místo, kde už běží výpověď od konkurence',
  /if \(c\.vypoved_do\) return false;/.test(lze),
  '— dvě výpovědi naráz na jedno místo by hráč nerozmotal');
ok('ani vlastní pozemek', /!c\.mine \|\| c\.pozemek/.test(lze));

ok('text o důvodu je v katalogu', !!cs['veta.najem_skoncil_duvod']);
ok('text o přisazení je v katalogu', !!cs['hra.slo_prisadit_a_zustat']);
ok('všech šest důvodů má text',
  ['hra.majitel_pozemek_prodal', 'hra.majitel_si_plochu_bere_pro', 'hra.benzinka_rusi_podnajmy',
    'hra.obchod_meni_provozovatele', 'hra.majitel_ma_lepsi_nabidku', 'hra.stiznosti_sousedu']
    .every((k) => !!cs[k]));

console.log(chyb ? '\n' + chyb + ' nesedí' : '\nvšechno sedí');
process.exit(chyb ? 1 : 0);
