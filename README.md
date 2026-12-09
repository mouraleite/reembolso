# Sistema de Reembolsos Moura Leite

Sistema web para gestão de reembolsos de despesas corporativas da Moura Leite: o colaborador lança a despesa com o comprovante, o aprovador analisa, o financeiro finaliza e o pagamento é feito via Sienge (título REEM, PIX ou TED).

O app funciona no navegador e pode ser instalado no celular ou computador como aplicativo (PWA).

---

## Visão geral

| Parte | Tecnologia |
|---|---|
| Servidor (backend) | Python 3.11 + FastAPI |
| Banco de dados | PostgreSQL no Supabase (produção) ou SQLite local (`reembolsos.db`, para testes) |
| Arquivos (comprovantes e PDFs) | Supabase Storage em produção; pastas `uploads/` e `exports/` localmente |
| Telas (frontend) | HTML + CSS + JavaScript puro, em `static/` (aplicativo de página única + PWA) |
| Login | E-mail e senha (JWT + bcrypt) e login Microsoft (Azure AD / Entra ID) |
| PDFs | ReportLab + pypdf |
| Publicação | Vercel (principal) ou Render |

### Integrações

- **Sienge (ERP)**: busca de credores, dados bancários e PIX, centros de custo, empresas, departamentos e planos financeiros; criação do título de reembolso (REEM) com o PDF anexado; sincronização do status de pagamento.
- **E-mail**: envio por Microsoft Graph (conta Microsoft 365) ou, como alternativa, por SMTP. Usado para avisos de rejeição, relatórios e datas de fechamento.
- **Azure Document Intelligence**: leitura automática (OCR) de notas fiscais e cupons para preencher a despesa.
- **Azure Maps**: busca de endereços e cálculo de rotas para despesas de quilometragem.
- **Notificações push**: avisos no navegador/celular (Web Push com chaves VAPID).
- **Rotina agendada (cron)**: toda sexta-feira às 12h (UTC, 9h em Brasília) o sistema lembra os aprovadores das despesas pendentes.

---

## Módulos

- **Painel**: resumo financeiro por status, gráfico por categoria, tarefas pendentes e despesas recentes.
- **Despesas**: lançamento com comprovante (JPG, PNG, PDF), leitura automática da nota, quilometragem com mapa, rateio entre centros de custo, regras por categoria e fluxo de aprovação.
- **Exportações**: relatórios em PDF (individuais ou em pacote .zip) e envio ao Sienge.
- **Calendário de pagamentos**: datas de fechamento e pagamento.
- **Administração**: usuários, perfis e funções, empresas, centros de custo, categorias e regras, políticas (incluindo o PDF da política de reembolso), motivos de rejeição, modelos de e-mail, logo da empresa e trilha de auditoria.

### Status de uma despesa

```
Rascunho → A enviar → Aguardando aprovação → Aprovado → Aguardando finalização → Finalizado → Enviado (Sienge) → Pago
                              ↓
                          Rejeitado → (corrigir e reenviar)
```

### Níveis de acesso

| Nível | O que faz |
|---|---|
| Usuário | Lança e acompanha as próprias despesas |
| Aprovador | Aprova ou rejeita despesas da sua equipe |
| Financeiro | Finaliza, exporta e envia para pagamento |
| Admin | Tudo acima, mais as configurações do sistema |

---

## Como rodar no computador (para testes)

1. Instale o Python 3.11.
2. No Windows, dê dois cliques em `iniciar.bat` (ou rode `iniciar.ps1` no PowerShell). Ele instala as dependências e abre o navegador.
3. Ou, pelo terminal:
   ```bash
   pip install -r requirements.txt
   uvicorn app:app --reload
   ```
4. Acesse **http://localhost:8000**. A documentação técnica da API fica em **http://localhost:8000/api/docs**.

Sem a variável `DATABASE_URL`, o sistema usa o banco local `reembolsos.db`. Na primeira execução com o banco vazio, ele cria dados de exemplo (usuários de teste, categorias, centros de custo e políticas). As senhas desses usuários de teste não ficam neste documento: peça a quem administra o sistema e **troque-as antes de qualquer uso real**.

---

## Configuração (variáveis de ambiente)

Os valores abaixo são configurados no painel da Vercel ou do Render, **nunca** escritos no código ou neste arquivo.

### Obrigatórias em produção

| Variável | Para que serve |
|---|---|
| `SECRET_KEY` | Chave que assina os logins. Use um valor longo e aleatório, exclusivo da produção. |
| `DATABASE_URL` | Endereço do banco PostgreSQL do Supabase. |
| `SUPABASE_URL` | Endereço do projeto Supabase (para guardar arquivos). |
| `SUPABASE_SERVICE_KEY` | Chave de serviço do Supabase. |
| `SUPABASE_BUCKET` | Nome do repositório de arquivos (padrão: `reembolsos`). |
| `CRON_SECRET` | Senha que protege a rotina agendada de sexta-feira. |
| `SIENGE_API_USER` / `SIENGE_API_PASSWORD` | Usuário e senha da API do Sienge. |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_CLAIMS_EMAIL` | Chaves das notificações push. |

### Conforme as funções usadas

| Variável | Para que serve |
|---|---|
| `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | Login Microsoft e envio de e-mail via Microsoft Graph |
| `AZURE_REDIRECT_URI` | Endereço de retorno do login Microsoft |
| `AZURE_MAIL_SENDER` | Caixa de e-mail que envia as mensagens |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_TLS` | Envio de e-mail por SMTP (alternativa ao Graph) |
| `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT`, `AZURE_DOCUMENT_INTELLIGENCE_KEY` | Leitura automática de notas fiscais |
| `AZURE_MAPS_CLIENT_ID` | Mapas e cálculo de quilometragem |
| `ENVIRONMENT` | Use `production` em produção |
| `FORCE_MIGRATIONS` | Use `1` só quando precisar forçar a atualização da estrutura do banco na Vercel |

---

## Publicação

- **Vercel** (principal): usa `vercel.json` e `api/index.py`. O `vercel.json` também agenda a rotina de sexta-feira.
- **Render** (alternativa): usa `render.yaml`.
- Os arquivos `index.html`, `sw.js` e `manifest.json` existem na raiz **e** em `static/` de propósito: a Vercel serve os da raiz. Ao alterar um deles, altere os dois.

---

## Estrutura do projeto

```
Projeto Reembolsos/
├── app.py                  # Aplicação principal (rotas, migrações, arquivos estáticos)
├── api/index.py            # Ponto de entrada na Vercel
├── auth.py                 # Login, senhas e tokens
├── database.py             # Conexão com o banco (Supabase ou SQLite)
├── models.py               # Tabelas do banco
├── schemas.py              # Formatos de dados da API
├── seed.py                 # Dados iniciais
├── storage.py              # Arquivos no Supabase Storage
├── email_service.py        # Envio de e-mails (Graph ou SMTP)
├── pdf_generator.py        # Geração dos PDFs
├── migrate_to_supabase.py  # Migração única do SQLite para o Supabase
├── routers/                # Rotas da API: auth, dashboard, expenses, exports, admin,
│                           #   users, sienge, maps, push, cron
├── services/               # Integrações: Sienge, Azure OCR, Azure Maps, push
├── static/                 # Telas: index.html, css/, js/, icons/, docs/, data/
├── index.html, sw.js, manifest.json   # Cópias usadas pela Vercel
├── vercel.json, render.yaml           # Configuração de publicação
├── iniciar.bat, iniciar.ps1           # Atalhos para rodar no Windows
└── requirements.txt
```

---

*Moura Leite © 2026 — Sistema de Reembolsos*
