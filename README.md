# vDesk — Acesso Remoto

Plataforma corporativa de acesso remoto e gestão centralizada de estações de trabalho para equipes de TI, combinando controle remoto multi-monitor de alta fluidez com visão em grade ao vivo e ações administrativas em lote.

## Estrutura de Pastas

```text
vDesk/
├── server.ts                          # Servidor Express + Vite + Hub WebSocket (/ws/admin e /ws/agent)
├── server/
│   ├── db.ts                          # Persistência SQLite (admins, máquinas, grupos, chaves, auditoria)
│   ├── auth.ts                        # Autenticação scrypt + tokens HMAC-SHA256 + validação de chaves
│   ├── full-installer.ts              # Empacotador completo ZIP e instalador tudo-em-um (.bat)
│   ├── windows-exe-kit.ts             # Gerador nativo de executáveis .EXE Windows
│   └── ws-hub.ts                      # Roteamento de frames, entrada remota e comandos em lote
├── shared/
│   └── protocol.ts                    # Contratos TypeScript compartilhados entre servidor, agente e painel
├── agent/
│   ├── vdesk-agent.ts                 # Agente silencioso em segundo plano (reconexão automática, sem UI)
│   ├── vdesk.agent.config.example.json
│   └── windows/
│       ├── screen-capture.ps1         # Captura multi-monitor .NET/JPEG configurável
│       ├── input-bridge.ps1           # Controle de mouse, teclado, clipboard e bloqueio Windows
│       └── install-service.ps1        # Instalação silenciosa em segundo plano (Agendador de Tarefas)
├── desktop/
│   └── VDeskDesktop.cs                # Aplicativo Desktop nativo Windows para administradores
├── src/
│   ├── App.tsx                        # Orquestração do painel administrativo e sessões remotas
│   └── components/
│       ├── VDeskLogo.tsx              # Identidade visual vDesk (obsidian + jade esmeralda)
│       ├── AuthGate.tsx               # Login e configuração inicial do Administrador de TI
│       ├── Sidebar.tsx                # Navegação lateral
│       ├── WorkstationGrid.tsx        # Grade ao vivo + Inventário + Ações em lote
│       ├── RemoteSessionView.tsx      # Sessão remota direta (multi-monitor, mouse/teclado, atalhos)
│       ├── AuditLogView.tsx           # Auditoria de acessos e exportação CSV
│       ├── TeamManagementView.tsx     # Gestão de contas de Administradores de TI
│       ├── DownloadStationView.tsx    # Instaladores completos, executáveis .EXE e vinculação
│       └── TestEndpointAgent.tsx      # Estação de teste WebSocket real para validação em navegador
├── assets/branding/
│   ├── vdesk-icon.svg                 # Ícone obsidian-esmeralda
│   ├── vdesk-horizontal.svg           # Logo horizontal vDesk
│   └── README.md                      # Guia de identidade visual
└── scripts/
    ├── build-installer.mjs            # Empacotamento do agente silencioso (dist-installer/agent)
    ├── build-windows-exes.ts          # Compilação dos executáveis .EXE no Windows
    ├── setup-windows-server.ps1       # Configurador automático do servidor Windows
    └── vdesk-agent-installer.iss      # Script Inno Setup para gerar vDesk-Estacao-Setup.exe
```

## Oracle Cloud Always Free (custo zero)

Configuração recomendada para produção com baixa latência no Brasil usando **VM Ampere A1** em São Paulo (`sa-saopaulo-1`, Ubuntu 24.04, `1 OCPU / 6 GB RAM`), **Docker Compose**, **Caddy** (HTTPS/WSS automático via Let's Encrypt) e domínio **DuckDNS**.

> **Arquitetura de rede:** somente o **Caddy** escuta publicamente em **TCP 80** e **TCP 443**. O servidor Node (`vdesk:3000`) fica **exclusivamente na rede interna do Docker** — **nunca** libere a porta `3000` na internet ou na Security List.

### 1. Domínio gratuito (DuckDNS)
1. Crie uma conta em [duckdns.org](https://www.duckdns.org/) e registre um subdomínio (ex.: `meu-vdesk.duckdns.org`).
2. Aponte o domínio para o **IP público** da sua VM na Oracle Cloud.

### 2. Regras de rede na Oracle Cloud (VCN Security List) e firewall da VM
Na **Security List** da VCN (Ingress Rules), libere **somente**:
- **TCP `80`** (origem `0.0.0.0/0`) — validação HTTP-01 do certificado Let's Encrypt e redirecionamento para HTTPS.
- **TCP `443`** (origem `0.0.0.0/0`) — painel HTTPS e conexões WSS dos agentes (`/ws/agent` e `/ws/admin`).
- **TCP `22`** (origem **restrita** ao seu IP `/32`) — acesso SSH administrativo.

**Não** crie regra de entrada para TCP `3000`.

No Ubuntu da VM (caso o firewall local `iptables`/`ufw` esteja ativo), permita também apenas `22`, `80` e `443`:
```bash
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

### 3. Instalar Docker e subir com Docker Compose
```bash
git clone <URL_DO_REPOSITORIO> vdesk
cd vdesk

# Gere as variáveis obrigatórias e crie o arquivo .env (nunca versione este arquivo)
cat > .env <<EOF
VDESK_DOMAIN=meu-vdesk.duckdns.org
SESSION_SECRET=$(openssl rand -hex 32)
ADMIN_PASSCODE=$(openssl rand -base64 24 | tr -d '/+=')
AGENT_ENROLLMENT_KEY=$(openssl rand -hex 24)
EOF
chmod 600 .env

# Revise os valores gerados e guarde ADMIN_PASSCODE e AGENT_ENROLLMENT_KEY em local seguro
cat .env

# Suba a pilha (o Caddy só inicia quando /api/health confirmar que o banco está saudável)
docker compose up -d --build
docker compose ps
```

- `VDESK_DOMAIN` e `SESSION_SECRET` são obrigatórios; o Compose falha com mensagem clara se faltarem.
- `APP_URL` é derivada automaticamente como `https://${VDESK_DOMAIN}` e passa a ser a fonte única das URLs dos instaladores (`wss://${VDESK_DOMAIN}/ws/agent`), mesmo se o painel for acessado por outro endereço.
- Os dados persistentes (`vdesk.db` e `.session-secret`) ficam no volume nomeado `vdesk_data` (`/app/data`).

### 4. Primeiro acesso (Administrador de TI)
1. Acesse `https://meu-vdesk.duckdns.org`.
2. Como `ADMIN_PASSCODE` está definido, o formulário de criação do primeiro **Administrador de TI** exigirá esse código de autorização inicial — impedindo que terceiros reivindiquem o painel antes de você.
3. Após criar sua conta, os acessos seguintes usam seu e-mail e senha normais.

### 5. Migrar estações já instaladas (L069, L1742 e demais)
1. No painel novo (`https://meu-vdesk.duckdns.org`), abra **Baixar vDesk para Estações**.
2. Baixe o instalador (`vDesk-Estacao.bat` ou gerador `.exe`) — ele já vem com `wss://meu-vdesk.duckdns.org/ws/agent` e a `AGENT_ENROLLMENT_KEY` embutida.
3. Execute o instalador **por cima** da instalação existente em cada estação Windows.
   - A reinstalação preserva `data\.agent-machine-id` e `data\.agent-access-code`, atualizando apenas a URL do servidor para `wss://` e o agente para a versão atual — **sem duplicar estações** no painel.
   - Em painel HTTPS, o acesso remoto usa diretamente o relay via Oracle (a tentativa `ws://` direta na LAN fica desativada pelo navegador por mixed content, evitando erros e travamentos).

### 6. Atualização sem perder dados
```bash
cd vdesk
git pull
docker compose up -d --build
```
O volume `vdesk_data` (banco SQLite, administradores, estações e grupos) e os volumes `caddy_data`/`caddy_config` (certificados TLS) são preservados entre rebuilds. No desligamento, o servidor fecha os WebSockets e executa `PRAGMA wal_checkpoint(TRUNCATE)` automaticamente.

### 7. Backup e restauração do volume de dados
**Backup:**
```bash
docker run --rm \
  -v vdesk_vdesk_data:/data:ro \
  -v "$(pwd)":/backup \
  alpine tar czf /backup/vdesk-backup-$(date +%F).tar.gz -C /data .
```
*(Confirme o nome exato do volume com `docker volume ls | grep vdesk_data`.)*

**Restauração:**
```bash
docker compose stop vdesk
docker run --rm \
  -v vdesk_vdesk_data:/data \
  -v "$(pwd)":/backup \
  alpine sh -c "rm -rf /data/* && tar xzf /backup/vdesk-backup-AAAA-MM-DD.tar.gz -C /data && chown -R 1000:1000 /data"
docker compose start vdesk
```

### 8. Quando a avaliação gratuita da Oracle terminar
Ao final dos 30 dias do crédito inicial, a conta permanece no plano **Always Free** (sem cobrança, desde que você **não** faça upgrade para *Pay As You Go*):
- A VM Ampere A1 de `1 OCPU / 6 GB RAM` continua ativa gratuitamente dentro da cota Always Free.
- Certifique-se de permanecer dentro dos limites de disco (até 200 GB no total de Boot/Block Volume) e tráfego mensal do Always Free.
- Mantenha o backup periódico do volume `vdesk_data` fora da VM para recuperação rápida se precisar recriar a instância.

---

## Execução local / LAN (apenas desenvolvimento ou rede interna)

1. **Iniciar o Servidor e Painel localmente:**
   ```bash
   npm run dev
   ```
   Acesse `http://localhost:3000` (somente rede local/desenvolvimento). No primeiro acesso, defina o primeiro **Administrador de TI** no formulário inicial.

2. **Vincular e testar uma estação em rede local:**
   - No painel, acesse **Baixar vDesk para Estações** para baixar os instaladores ou use **Estação de Teste** para registrar uma estação dual-monitor real via WebSocket (`/ws/agent`).
   - **Agente em rede local (LAN, apenas HTTP interno):**
     ```bash
     VDESK_SERVER_URL=ws://IP_INTERNO_DA_LAN:3000/ws/agent VDESK_ENROLLMENT_KEY=SUA_CHAVE npm run agent:start
     ```
   - Em painel HTTP local, a conexão direta LAN (`ws://` porta `19876`) continua disponível automaticamente. Em produção via HTTPS, use sempre `wss://SEU_DOMINIO/ws/agent`.

3. **Gerar o Pacote / Instalador Silencioso:**
   ```bash
   npm run build
   npm run build:installer
   ```
   Em seguida, no Windows com **Inno Setup** instalado, compile `scripts/vdesk-agent-installer.iss` para gerar o executável `vDesk-Estacao-Setup.exe`.

