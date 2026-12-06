-- Kdo komu vzal místo. Hra si to dosud nikde nepamatovala: u záboru zůstalo
-- jen počítadlo takeovers, komu se místo vzalo se nevedlo nikde, a doručenka
-- o přepadu se dala přečíst jednou a tím to skončilo.
--
-- Řádek se zapíše při každém převodu — když doběhne výpovědní doba i když
-- místo přejde bleskovým převzetím. Starší převody se dopočítají z doručenek,
-- které o nich tehdy přišly; ty mají zdroj = 'dopocet', spot_id prázdné
-- a pocet rovnou tomu, kolik míst ta doručenka hlásila.
--
-- dor_id drží id doručenky, ze které dopočet vznikl. Unikátní je proto, aby
-- se dopočet nedal spustit dvakrát a historie se nezdvojila.
CREATE TABLE "game_spot_prevody" (
  "id"      SERIAL PRIMARY KEY,
  "spot_id" VARCHAR(120),
  "nazev"   VARCHAR(160),
  "z_id"    INTEGER NOT NULL,
  "z_nick"  VARCHAR(24) NOT NULL,
  -- Útočník z dopočtu se nemusí podařit najít: doručenka nese jméno firmy,
  -- a to se dá mezitím přejmenovat. Pak zůstane jen jméno.
  "na_id"   INTEGER,
  "na_nick" VARCHAR(24) NOT NULL,
  "pocet"   INTEGER NOT NULL DEFAULT 1,
  "duvod"   VARCHAR(12) NOT NULL,
  "zdroj"   VARCHAR(8) NOT NULL DEFAULT 'zapis',
  "dor_id"  INTEGER,
  "kdy"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "game_spot_prevody_z_id_kdy_idx"  ON "game_spot_prevody"("z_id", "kdy");
CREATE INDEX "game_spot_prevody_na_id_kdy_idx" ON "game_spot_prevody"("na_id", "kdy");
CREATE UNIQUE INDEX "game_spot_prevody_dor_id_key" ON "game_spot_prevody"("dor_id");
