-- Jednorazova nahrada fondum za podily, ktere se jim od 19. 11. do 4. 12.
-- nevyplacely. Unikatni index na aliance_id hlida, ze odskodne dostane
-- kazdy fond nejvys jednou.
CREATE TABLE "game_fond_nahrada" (
    "id" SERIAL NOT NULL,
    "aliance_id" INTEGER NOT NULL,
    "castka" DOUBLE PRECISION NOT NULL,
    "zmereno" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "odhad" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "od" TIMESTAMP(3) NOT NULL,
    "do_kdy" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "game_fond_nahrada_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "game_fond_nahrada_aliance" ON "game_fond_nahrada"("aliance_id");
