-- Kredit telefonního čísla: odkud vznikl. (Požadavek #161)
-- 'call'   = přiřazen z historie hovorů Infolinky
-- 'manual' = ručně zadaný na číslo, které v historii není (Reklamace praní)
-- Stávající řádky dostanou 'call', protože jinak se do teď zadat nedaly.
ALTER TABLE "phone_credits" ADD COLUMN "source" VARCHAR(16) NOT NULL DEFAULT 'call';
