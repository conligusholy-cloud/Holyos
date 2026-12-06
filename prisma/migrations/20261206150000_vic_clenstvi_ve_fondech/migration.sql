-- Jeden hrac smi byt clenem VICE fondu.
--
-- Pravidlo "jedno clenstvi" drzel castecny unikatni index: na sloupci
-- player_id, kde stav = 'clen'. Drzela ho tedy databaze, ne kod -- schvalne,
-- aby se na souběh dvou prijeti ve stejnou vterinu nedalo zapomenout.
--
-- Ted pravidlo padá, takze musi padnout i index. Co ZUSTAVA: dvakrat do
-- tehoz fondu se vstoupit neda -- to hlida unikatni index na dvojici
-- (aliance_id, player_id), ktery se nemeni.
DROP INDEX IF EXISTS "game_aliance_clen_jedno_clenstvi";
