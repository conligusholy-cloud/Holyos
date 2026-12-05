-- Akcii fondu smi drzet hrac NEBO jiny fond.
--
-- Dosud byl drzitel natvrdo player_id. Presne na tomhle stal bug s fondovymi
-- podily: drzitel muze byt hrac nebo fond a kde se s tim nepocita, tam se
-- bud nevyplaci, nebo to spadne. Proto je tu CHECK, ktery pusti prave jednu
-- z moznosti -- aby radek, o kterem by kod nevedel, co je zac, vubec nevznikl.
ALTER TABLE "game_akcie" ALTER COLUMN "player_id" DROP NOT NULL;
ALTER TABLE "game_akcie" ADD COLUMN "fond_id" INTEGER;

-- Za kolik fond ty akcie koupil, se uz vede ve sloupci porizovaci. Hodnota
-- fondu se z ciziho fondu pocita PRAVE timhle cislem: skutecna hodnota by se
-- zacyklila, kdyby se dva fondy vlastnily navzajem.

-- Prave jeden drzitel, nikdy obojí a nikdy žádný.
ALTER TABLE "game_akcie" ADD CONSTRAINT "game_akcie_drzitel"
  CHECK (("player_id" IS NULL) <> ("fond_id" IS NULL));

-- Fond nesmi drzet sam sebe: nevydane akcie uz eviduje akcie_vydano.
ALTER TABLE "game_akcie" ADD CONSTRAINT "game_akcie_ne_sam_sebe"
  CHECK ("fond_id" IS NULL OR "fond_id" <> "aliance_id");

-- Jeden radek na drzitele a fond. NULL se v unikatnim indexu neporovnavaji,
-- takze si hraci a fondy nelezou do zeli.
CREATE UNIQUE INDEX "game_akcie_fond_fond" ON "game_akcie"("aliance_id", "fond_id");
CREATE INDEX "game_akcie_fond_id" ON "game_akcie"("fond_id");

-- Upis fondem: kupujicim neni hrac. Sloupec kupujici_id proto smi byt prazdny
-- a kdo opravdu kupoval, nese kupujici_fond_id.
--
-- POZOR na vyznam prazdneho kupujici_id v akcie.kapital(): obchod BEZ
-- prodavajiciho je upis a pocita se jako penize do pokladny jeste driv, nez
-- se na kupujiciho vubec kouka. Upis fondem ma obe strany prazdne, takze
-- spadne spravne do upisu a ne do zpetneho vykupu.
ALTER TABLE "game_akcie_obchod" ALTER COLUMN "kupujici_id" DROP NOT NULL;
ALTER TABLE "game_akcie_obchod" ADD COLUMN "kupujici_fond_id" INTEGER;
