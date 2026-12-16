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

## Como Executar

1. **Iniciar o Servidor e Painel Admin:**
   ```bash
   npm run dev
   ```
   Acesse `http://localhost:3000`. No primeiro acesso, defina o primeiro **Administrador de TI** no formulário inicial (ou configure `ADMIN_PASSCODE` nas variáveis de ambiente).

2. **Vincular e Testar uma Estação:**
   - No painel, acesse **Baixar vDesk** para baixar o instalador completo (`vDesk-Instalador-Completo.bat`) ou os executáveis `.exe` para estações.
   - **Teste rápido no navegador:** clique em **Estação Teste** para registrar uma estação dual-monitor real via WebSocket (`/ws/agent`).
   - **Agente em máquina Windows/Linux real:**
     ```bash
     VDESK_SERVER_URL=ws://IP_DO_SERVIDOR:3000/ws/agent VDESK_ENROLLMENT_KEY=VDESK-... npm run agent:start
     ```
   - Abra **Grade ao Vivo** e clique em **Acessar** (com ou sem solicitação de permissão na tela do usuário).

3. **Gerar o Pacote / Instalador Silencioso:**
   ```bash
   npm run build
   npm run build:installer
   ```
   Em seguida, no Windows com **Inno Setup** instalado, compile `scripts/vdesk-agent-installer.iss` para gerar o executável `vDesk-Estacao-Setup.exe`.
