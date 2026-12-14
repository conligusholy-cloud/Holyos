-- Právník AI: knihovna expertních agentů a právní případy.
CREATE TABLE "legal_agents" (
  "id" SERIAL NOT NULL,
  "nazev" VARCHAR(160) NOT NULL,
  "obor" VARCHAR(200) NOT NULL,
  "popis" TEXT,
  "system_prompt" TEXT NOT NULL,
  "z_hlavniho" BOOLEAN NOT NULL DEFAULT true,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "created_by" VARCHAR(120),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "legal_agents_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "legal_agents_active_idx" ON "legal_agents"("active");

CREATE TABLE "legal_cases" (
  "id" SERIAL NOT NULL,
  "nazev" VARCHAR(200) NOT NULL,
  "zadani" TEXT NOT NULL,
  "stav" VARCHAR(12) NOT NULL DEFAULT 'zadano',
  "plan" JSONB,
  "tym" JSONB,
  "vlakno" JSONB,
  "souhrn" JSONB,
  "created_by" VARCHAR(120),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "legal_cases_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "legal_cases_stav_updated_at_idx" ON "legal_cases"("stav", "updated_at");
