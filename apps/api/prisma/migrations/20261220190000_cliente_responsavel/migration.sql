-- Contato responsável pelo cliente (parente que cuida do seguro e fala pelo WhatsApp no lugar dele).
ALTER TABLE "clients" ADD COLUMN "responsavel_nome" TEXT;
ALTER TABLE "clients" ADD COLUMN "responsavel_telefone" TEXT;
ALTER TABLE "clients" ADD COLUMN "responsavel_relacao" TEXT;
CREATE INDEX "clients_responsavel_telefone_idx" ON "clients"("responsavel_telefone");
