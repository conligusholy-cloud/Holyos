-- Statistiky webu Elvios Corp: zobrazení stránek (bez cookies a bez IP adres).
CREATE TABLE "elvios_pageviews" (
  "id" SERIAL NOT NULL,
  "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "path" VARCHAR(200) NOT NULL,
  "lang" VARCHAR(4) NOT NULL DEFAULT 'cs',
  "ref_host" VARCHAR(120),
  "utm_source" VARCHAR(80),
  "utm_medium" VARCHAR(80),
  "utm_campaign" VARCHAR(80),
  "device" VARCHAR(10) NOT NULL DEFAULT 'desktop',
  "browser" VARCHAR(20) NOT NULL DEFAULT 'jiný',
  "os" VARCHAR(20) NOT NULL DEFAULT 'jiný',
  "visitor" VARCHAR(20) NOT NULL,
  "role" VARCHAR(10) NOT NULL DEFAULT 'anonym',
  "status" INTEGER NOT NULL DEFAULT 200,
  "is_bot" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "elvios_pageviews_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "elvios_pageviews_at_idx" ON "elvios_pageviews"("at");
CREATE INDEX "elvios_pageviews_visitor_at_idx" ON "elvios_pageviews"("visitor", "at");
