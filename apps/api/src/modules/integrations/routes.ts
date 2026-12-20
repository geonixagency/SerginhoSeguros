// Integrações máquina-a-máquina (sem login de usuário), autenticadas por token próprio.
// Hoje: o fluxo de atendimento do WhatsApp no n8n pergunta se quem escreveu já é cliente,
// para cumprimentar pelo nome e pular o menu. Devolve o mínimo (nome e status), nunca CPF,
// endereço ou apólices: o token fica num sistema externo.
import type { FastifyInstance } from "fastify";
import { timingSafeEqual } from "node:crypto";
import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { badRequest, forbidden, unavailable } from "../../lib/errors";
import { primeiroNome } from "../messaging/template";

function tokenOk(given: unknown): boolean {
  if (!env.N8N_API_TOKEN || typeof given !== "string" || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(env.N8N_API_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Telefone de WhatsApp (JID, com ou sem 55, com ou sem o 9º dígito) -> DDD + número.
 * Devolve null se não parecer um telefone brasileiro.
 */
export function telefoneBr(v: string): string | null {
  let d = (v.split("@")[0] ?? "").replace(/\D/g, "");
  if (d.length >= 12 && d.startsWith("55")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 12 && d.startsWith("0")) d = d.slice(1);
  if (d.length !== 10 && d.length !== 11) return null;
  const ddd = Number(d.slice(0, 2));
  if (ddd < 11 || ddd > 99) return null;
  return d;
}

export interface Candidato {
  id: string;
  nome: string;
  status: string;
  telefone: string | null;
  /** Só dígitos: 14 = CNPJ (empresa). */
  cpf_cnpj?: string | null;
}

/** Mesmo DDD e mesmos 8 dígitos finais (o 9º dígito pode faltar no cadastro ou no WhatsApp). */
export function mesmosTelefones(tel: string, candidatos: Candidato[]): Candidato[] {
  const ddd = tel.slice(0, 2);
  const fim = tel.slice(-8);
  return candidatos.filter((c) => {
    const t = telefoneBr(c.telefone ?? "");
    return t !== null && t.slice(0, 2) === ddd && t.slice(-8) === fim;
  });
}

/**
 * Nome para a saudação. Um cliente: o primeiro nome dele. Vários no mesmo telefone (ex.: casal):
 * o que bater com o nome do perfil do WhatsApp; se nenhum ou mais de um bater, o primeiro nome
 * comum a todos; senão vazio (o fluxo cumprimenta sem nome).
 */
export function nomeSaudacao(clientes: Array<{ nome: string }>, nomePerfil?: string): string {
  const nomes = [...new Set(clientes.map((c) => primeiroNome(c.nome)).filter(Boolean))];
  if (nomes.length === 1) return nomes[0]!;
  const sem = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const perfil = primeiroNome(nomePerfil ?? "");
  if (perfil) {
    const bate = nomes.filter((n) => sem(n) === sem(perfil));
    if (bate.length === 1) return bate[0]!;
  }
  return "";
}

export default async function integrationRoutes(app: FastifyInstance) {
  app.get("/n8n/cliente-por-telefone", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req) => {
    if (!env.N8N_API_TOKEN) throw unavailable("Integração desativada (N8N_API_TOKEN não definido)");
    if (!tokenOk(req.headers["x-api-token"])) throw forbidden("Token inválido");
    const q = req.query as { telefone?: string; nome_perfil?: string };
    const tel = telefoneBr(String(q.telefone ?? ""));
    if (!tel) throw badRequest("Telefone inválido");

    // Pré-filtro no banco pelos 8 finais (só dígitos); DDD e formato conferidos em memória.
    const candidatos = await prisma.$queryRaw<Candidato[]>`
      SELECT id, nome, status::text AS status, telefone, cpf_cnpj FROM clients
      WHERE telefone IS NOT NULL AND right(regexp_replace(telefone, '\\D', '', 'g'), 8) = ${tel.slice(-8)}`;
    const clientes = mesmosTelefones(tel, candidatos).sort((a, b) => (a.status === b.status ? 0 : a.status === "ATIVO" ? -1 : 1));
    req.log.info({ encontrados: clientes.length }, "n8n: consulta de cliente por telefone");
    return {
      encontrado: clientes.length > 0,
      total: clientes.length,
      ativo: clientes.some((c) => c.status === "ATIVO"),
      // Empresa (CNPJ) não tem "primeiro nome": a saudação vai sem nome.
      nome_saudacao: nomeSaudacao(clientes.filter((c) => (c.cpf_cnpj ?? "").replace(/\D/g, "").length !== 14), q.nome_perfil),
      empresa: clientes.length > 0 && clientes.every((c) => (c.cpf_cnpj ?? "").replace(/\D/g, "").length === 14),
      clientes: clientes.slice(0, 5).map((c) => ({ nome: c.nome, primeiro_nome: primeiroNome(c.nome), status: c.status })),
    };
  });
}
