import { describe, expect, it } from "vitest";
import { mesmosTelefones, nomeSaudacao, telefoneBr } from "../src/modules/integrations/routes";

describe("n8n: cliente por telefone", () => {
  it("normaliza JID e telefones com 55, zero e máscara", () => {
    expect(telefoneBr("5514998887777@s.whatsapp.net")).toBe("14998887777");
    expect(telefoneBr("551498887777")).toBe("1498887777");
    expect(telefoneBr("(14) 99888-7777")).toBe("14998887777");
    expect(telefoneBr("014998887777")).toBe("14998887777");
    expect(telefoneBr("123")).toBeNull();
    expect(telefoneBr("123456789@lid")).toBeNull();
  });
  it("casa com e sem o 9º dígito, exigindo o mesmo DDD", () => {
    const cands = [
      { id: "a", nome: "MARIA DA SILVA", status: "ATIVO", telefone: "14998887777" },
      { id: "b", nome: "João", status: "INATIVO", telefone: "5514 9888-7777" },
      { id: "c", nome: "Outro DDD", status: "ATIVO", telefone: "11998887777" },
    ];
    expect(mesmosTelefones("1498887777", cands).map((c) => c.id)).toEqual(["a", "b"]);
  });
  it("saudação: um nome, desempate pelo perfil, ou vazio", () => {
    expect(nomeSaudacao([{ nome: "MARIA DA SILVA" }])).toBe("Maria");
    expect(nomeSaudacao([{ nome: "Maria A" }, { nome: "maria b" }])).toBe("Maria");
    expect(nomeSaudacao([{ nome: "Maria" }, { nome: "José" }], "José Carlos")).toBe("José");
    expect(nomeSaudacao([{ nome: "Maria" }, { nome: "José" }], "Zé")).toBe("");
  });
});
