# Identidade Visual e Ícones — vDesk

Os ativos vetoriais oficiais da aplicação estão em `assets/branding/`:

- `vdesk-icon.svg`: Ícone quadrado em fundo obsidian escuro (`#0E1117`) com o símbolo entrelaçado em esmeralda (`#10B981` / `#34D399`) e núcleo luminoso.
- `vdesk-horizontal.svg`: Marca horizontal com o símbolo do olho em esmeralda e tipografia *vDesk — ACESSO REMOTO*.

## Como gerar `.png` e `.ico` para instaladores Windows

Os scripts do servidor (`server/windows-exe-kit.ts` e `scripts/build-installer.mjs`) geram automaticamente o ícone `vdesk.ico` multi-resolução diretamente via GDI+ ou ImageMagick:

```bash
# Via ImageMagick (opcional)
magick convert assets/branding/vdesk-icon.svg -define icon:auto-resize=256,128,64,48,32,16 assets/branding/vdesk.ico
magick convert assets/branding/vdesk-icon.svg -resize 512x512 assets/branding/vdesk-icon-512.png
```

O script do instalador (`scripts/build-installer.mjs` e `scripts/vdesk-agent-installer.iss`) referencia automaticamente `assets/branding/vdesk.ico`.
