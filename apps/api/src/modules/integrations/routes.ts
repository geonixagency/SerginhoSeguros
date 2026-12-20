// Integrações máquina-a-máquina (sem login de usuário), autenticadas por token próprio.
// Hoje: o fluxo de atendimento do WhatsApp no n8n pergunta se quem escreveu já é cliente,
// para cumprimentar pelo nome e pular o menu. Devolve o mínimo (nome e status), nunca CPF,
// endereço ou apólices: o token fica num sistema externo.
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { timingSafeEqual } from "node:crypto";
import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { badRequest, forbidden, unavailable } from "../../lib/errors";
import { primeiroNome } from "../messaging/template";
import { parse } from "../../lib/validate";
import { audit } from "../../lib/audit";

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
export function mesmosTelefones<T extends Candidato>(tel: string, candidatos: T[]): T[] {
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

const ResponsaveisSchema = z.object({
  /** true = troca o responsável já cadastrado; false (padrão) = só preenche cliente sem responsável. */
  sobrescrever: z.boolean().optional(),
  itens: z
    .array(
      z.object({
        /** Pasta da base (identidade do cliente); se faltar, usa o nome exato. */
        cliente: z.string().trim().min(2).max(200),
        nome: z.string().trim().max(120).optional().nullable(),
        telefone: z.string().trim().min(8).max(30),
        relacao: z.string().trim().max(60).optional().nullable(),
      }),
    )
    .min(1)
    .max(500),
});

function guard(req: FastifyRequest) {
  if (!env.N8N_API_TOKEN) throw unavailable("Integração desativada (N8N_API_TOKEN não definido)");
  if (!tokenOk(req.headers["x-api-token"])) throw forbidden("Token inválido");
}

const doc = (c: { cpf_cnpj?: string | null }) => (c.cpf_cnpj ?? "").replace(/\D/g, "");

export default async function integrationRoutes(app: FastifyInstance) {
  app.get("/n8n/cliente-por-telefone", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req) => {
    guard(req);
    const q = req.query as { telefone?: string; nome_perfil?: string };
    const tel = telefoneBr(String(q.telefone ?? ""));
    if (!tel) throw badRequest("Telefone inválido");

    // Pré-filtro no banco pelos 8 finais (só dígitos); DDD e formato conferidos em memória.
    const fim = tel.slice(-8);
    const candidatos = await prisma.$queryRaw<Candidato[]>`
      SELECT id, nome, status::text AS status, telefone, cpf_cnpj FROM clients
      WHERE telefone IS NOT NULL AND right(regexp_replace(telefone, '\\D', '', 'g'), 8) = ${fim}`;
    const clientes = mesmosTelefones(tel, candidatos).sort((a, b) => (a.status === b.status ? 0 : a.status === "ATIVO" ? -1 : 1));

    if (clientes.length) {
      req.log.info({ encontrados: clientes.length }, "n8n: consulta de cliente por telefone");
      return {
        encontrado: true,
        tipo: "titular",
        total: clientes.length,
        ativo: clientes.some((c) => c.status === "ATIVO"),
        // Empresa (CNPJ) não tem "primeiro nome": a saudação vai sem nome.
        nome_saudacao: nomeSaudacao(clientes.filter((c) => doc(c).length !== 14), q.nome_perfil),
        empresa: clientes.every((c) => doc(c).length === 14),
        clientes: clientes.slice(0, 5).map((c) => ({ nome: c.nome, primeiro_nome: primeiroNome(c.nome), status: c.status })),
      };
    }

    // Não é o telefone de um cliente: pode ser o responsável (parente que cuida do seguro de alguém).
    const resp = await prisma.$queryRaw<Array<Candidato & { responsavel_nome: string | null; responsavel_relacao: string | null }>>`
      SELECT id, nome, status::text AS status, responsavel_telefone AS telefone, cpf_cnpj, responsavel_nome, responsavel_relacao FROM clients
      WHERE responsavel_telefone IS NOT NULL AND right(regexp_replace(responsavel_telefone, '\\D', '', 'g'), 8) = ${fim}`;
    const representados = mesmosTelefones(tel, resp);
    req.log.info({ encontrados: 0, responsavel_de: representados.length }, "n8n: consulta de cliente por telefone");
    if (!representados.length) {
      return { encontrado: false, tipo: null, total: 0, ativo: false, nome_saudacao: "", empresa: false, clientes: [] };
    }
    const nomesResp = representados.map((c) => ({ nome: c.responsavel_nome ?? "" })).filter((c) => c.nome.trim());
    return {
      encontrado: true,
      tipo: "responsavel",
      total: representados.length,
      ativo: representados.some((c) => c.status === "ATIVO"),
      nome_saudacao: nomeSaudacao(nomesResp, q.nome_perfil),
      empresa: false,
      relacao: representados[0]?.responsavel_relacao ?? null,
      clientes: representados.slice(0, 5).map((c) => ({ nome: c.nome, primeiro_nome: primeiroNome(c.nome), status: c.status })),
    };
  });

  // Carga em lote dos responsáveis (parentes que cuidam do seguro) achados no WhatsApp da corretora.
  app.post("/n8n/responsaveis", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    guard(req);
    const input = parse(ResponsaveisSchema, req.body);
    const out = { atualizados: 0, ja_tinham: 0, nao_encontrados: [] as string[], telefone_invalido: [] as string[] };
    for (const it of input.itens) {
      const tel = telefoneBr(it.telefone);
      if (!tel) {
        out.telefone_invalido.push(it.cliente);
        continue;
      }
      const c =
        (await prisma.client.findUnique({ where: { pasta: it.cliente } })) ??
        (await prisma.client.findFirst({ where: { nome: { equals: it.cliente, mode: "insensitive" } } }));
      if (!c) {
        out.nao_encontrados.push(it.cliente);
        continue;
      }
      if (c.responsavelTelefone && !input.sobrescrever) {
        out.ja_tinham++;
        continue;
      }
      const depois = { responsavelNome: it.nome?.trim() || null, responsavelTelefone: tel, responsavelRelacao: it.relacao?.trim() || null };
      await prisma.client.update({ where: { id: c.id }, data: depois });
      await audit(
        null,
        "RESPONSAVEL_IMPORTADO",
        "Client",
        c.id,
        { responsavelNome: c.responsavelNome, responsavelTelefone: c.responsavelTelefone, responsavelRelacao: c.responsavelRelacao },
        depois,
      );
      out.atualizados++;
    }
    req.log.info({ atualizados: out.atualizados, ja_tinham: out.ja_tinham, nao_encontrados: out.nao_encontrados.length }, "n8n: responsáveis importados");
    return out;
  });
}
