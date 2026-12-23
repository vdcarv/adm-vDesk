import React, { useEffect, useRef, useState } from 'react';
import { Monitor, Power, PowerOff } from 'lucide-react';
import type {
  BatchActionType,
  QualityPreset,
  RemoteFileEntry,
  RemoteInputEvent,
  RemoteProcessEntry,
} from '../../shared/protocol.ts';

interface TestEndpointAgentProps {
  groups: string[];
  enrollmentKeyRequired?: boolean;
}

interface VirtualFsItem {
  isDirectory: boolean;
  content: string;
  modifiedAt: string;
}

interface AgentWindowState {
  cursorX: number;
  cursorY: number;
  activeApp: 'erp' | 'browser' | 'terminal' | 'explorer';
  typedLines: string[];
  locked: boolean;
  broadcastBanner: string | null;
  lastClickNote: string;
  clipboardText: string;
  processes: RemoteProcessEntry[];
  fs: Record<string, VirtualFsItem>;
}

const INITIAL_VFS: Record<string, VirtualFsItem> = {
  'C:\\': { isDirectory: true, content: '', modifiedAt: '2026-11-28T10:00:00Z' },
  'C:\\Users': { isDirectory: true, content: '', modifiedAt: '2026-11-28T10:00:00Z' },
  'C:\\Users\\lucas.ferreira': { isDirectory: true, content: '', modifiedAt: '2026-11-28T10:00:00Z' },
  'C:\\Users\\lucas.ferreira\\Desktop': { isDirectory: true, content: '', modifiedAt: '2026-12-01T08:00:00Z' },
  'C:\\Users\\lucas.ferreira\\Desktop\\Manifesto_Operacao.txt': {
    isDirectory: false,
    content: 'MANIFESTO 9481 - MATRIZ -> FILIAL SP\r\nStatus: Em transito\r\nResponsavel: Carlos Almeida',
    modifiedAt: '2026-12-01T08:15:00Z',
  },
  'C:\\Users\\lucas.ferreira\\Desktop\\Atalho_ERP.url': {
    isDirectory: false,
    content: '[InternetShortcut]\r\nURL=https://erp.vdesk.local',
    modifiedAt: '2026-11-30T14:20:00Z',
  },
  'C:\\Users\\lucas.ferreira\\Downloads': { isDirectory: true, content: '', modifiedAt: '2026-12-01T07:50:00Z' },
  'C:\\Users\\lucas.ferreira\\Downloads\\Relatorio_Operacao_Nov.csv': {
    isDirectory: false,
    content: 'codigo,unidade,indice,status\r\nVDK-4021,BH-SP,586,ATIVO\r\nVDK-8812,BH-RJ,438,MANUTENCAO',
    modifiedAt: '2026-11-29T17:10:00Z',
  },
  'C:\\vDesk': { isDirectory: true, content: '', modifiedAt: '2026-11-20T09:00:00Z' },
  'C:\\vDesk\\config.ini': {
    isDirectory: false,
    content: '[servico]\nnome=vDesk Acesso Remoto\nservidor=vdesk.empresa.local',
    modifiedAt: '2026-11-20T09:05:00Z',
  },
};

export const TestEndpointAgent: React.FC<TestEndpointAgentProps> = ({
  groups,
  enrollmentKeyRequired = false,
}) => {
  const [hostname, setHostname] = useState('VDSK-FIN-042');
  const [windowsUser, setWindowsUser] = useState('lucas.ferreira');
  const [groupName, setGroupName] = useState(groups[0] || 'Matriz — Administrativo');
  const [enrollmentKey, setEnrollmentKey] = useState('');
  const [connected, setConnected] = useState(false);
  const [statusMsg, setStatusMsg] = useState('Desconectado');
  const [inSession, setInSession] = useState(false);
  const authErrorRef = useRef<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<AgentWindowState>({
    cursorX: 0.5,
    cursorY: 0.5,
    activeApp: 'erp',
    typedLines: [
      'C:\\Users\\lucas.ferreira> netstat -an | findstr 3000',
      '  TCP    192.168.10.42:51822   192.168.10.10:3000    ESTABLISHED',
      'C:\\Users\\lucas.ferreira> _',
    ],
    locked: false,
    broadcastBanner: null,
    lastClickNote: 'Aguardando entrada remota',
    clipboardText: 'https://erp.vdesk.local/manifesto/9481',
    processes: [
      { pid: 4120, name: 'chrome.exe', title: 'Portal Corporativo — Google Chrome', memoryMb: 428.4 },
      { pid: 2944, name: 'erp-client.exe', title: 'Sistema ERP — Gestão Operacional', memoryMb: 215.2 },
      { pid: 1840, name: 'explorer.exe', title: 'Área de Trabalho', memoryMb: 96.5 },
      { pid: 5210, name: 'powershell.exe', title: 'Windows PowerShell', memoryMb: 64.1 },
      { pid: 904, name: 'vdesk-agent.exe', title: 'Serviço Silencioso vDesk', memoryMb: 38.0 },
    ],
    fs: { ...INITIAL_VFS },
  });
  const activeMonitorRef = useRef<number>(0);
  const qualityRef = useRef<QualityPreset>('balanced');
  const streamingRef = useRef<boolean>(false);

  const drawDesktopFrame = (monitorIdx: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const st = stateRef.current;

    const grad = ctx.createLinearGradient(0, 0, w, h);
    if (monitorIdx === 0) {
      grad.addColorStop(0, '#0F172A');
      grad.addColorStop(1, '#1E293B');
    } else {
      grad.addColorStop(0, '#111827');
      grad.addColorStop(1, '#1F2937');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = '#10B981';
    ctx.fillRect(0, 0, w, 4);

    if (st.locked) {
      ctx.fillStyle = '#090B0E';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#10B981';
      ctx.fillRect(w / 2 - 140, h / 2 - 60, 280, 4);
      ctx.fillStyle = '#F3F4F6';
      ctx.font = 'bold 26px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Estação Bloqueada pela TI', w / 2, h / 2 - 12);
      ctx.fillStyle = '#9CA3AF';
      ctx.font = '15px sans-serif';
      ctx.fillText(`${hostname} · ${windowsUser}`, w / 2, h / 2 + 22);
      ctx.textAlign = 'left';
      return;
    }

    if (monitorIdx === 0) {
      const icons = [
        { label: 'ERP Corporativo', y: 40, id: 'erp' as const },
        { label: 'Navegador', y: 120, id: 'browser' as const },
        { label: 'Prompt CMD', y: 200, id: 'terminal' as const },
        { label: 'Arquivos', y: 280, id: 'explorer' as const },
      ];
      icons.forEach((ic) => {
        ctx.fillStyle = st.activeApp === ic.id ? '#10B981' : '#334155';
        ctx.fillRect(28, ic.y, 44, 44);
        ctx.fillStyle = '#F3F4F6';
        ctx.font = 'bold 11px sans-serif';
        ctx.fillText(ic.label, 24, ic.y + 62);
      });

      const wx = 120;
      const wy = 42;
      const ww = w - 160;
      const wh = h - 104;
      ctx.fillStyle = '#F8FAFC';
      ctx.fillRect(wx, wy, ww, wh);
      ctx.fillStyle = '#0F172A';
      ctx.fillRect(wx, wy, ww, 34);
      ctx.fillStyle = '#F3F4F6';
      ctx.font = 'bold 13px sans-serif';
      const title =
        st.activeApp === 'erp'
          ? 'Sistema ERP — Gestão Operacional e Faturamento'
          : st.activeApp === 'browser'
            ? 'Google Chrome — Intranet Corporativa'
            : st.activeApp === 'terminal'
              ? 'Prompt de Comando — Windows PowerShell'
              : 'Explorador de Arquivos — C:\\Users\\lucas.ferreira';
      ctx.fillText(title, wx + 14, wy + 22);

      if (st.activeApp === 'erp') {
        ctx.fillStyle = '#10B981';
        ctx.fillRect(wx + 20, wy + 52, 170, 32);
        ctx.fillStyle = '#05130D';
        ctx.font = 'bold 12px sans-serif';
        ctx.fillText('Monitoramento Ativo', wx + 34, wy + 72);

        ctx.fillStyle = '#0F172A';
        ctx.font = 'bold 16px sans-serif';
        ctx.fillText(`Estação: ${hostname} (${windowsUser})`, wx + 20, wy + 114);
        ctx.fillStyle = '#475569';
        ctx.font = '13px sans-serif';
        ctx.fillText(`Setor: ${groupName}`, wx + 20, wy + 138);
        ctx.fillText(`Última interação remota: ${st.lastClickNote}`, wx + 20, wy + 162);

        ctx.fillStyle = '#E2E8F0';
        ctx.fillRect(wx + 20, wy + 186, ww - 40, 28);
        ctx.fillStyle = '#0F172A';
        ctx.font = 'bold 12px monospace';
        ctx.fillText('MANIFESTO-9481   |   MATRIZ -> FILIAL SP   |   EM TRANSITO', wx + 32, wy + 205);
        ctx.fillStyle = '#F1F5F9';
        ctx.fillRect(wx + 20, wy + 220, ww - 40, 28);
        ctx.fillStyle = '#0F172A';
        ctx.fillText('MANIFESTO-9482   |   MATRIZ -> FILIAL MG   |   CONFERIDO', wx + 32, wy + 239);
      } else if (st.activeApp === 'browser') {
        ctx.fillStyle = '#E2E8F0';
        ctx.fillRect(wx, wy + 34, ww, 34);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(wx + 16, wy + 40, ww - 32, 22);
        ctx.fillStyle = '#334155';
        ctx.font = '12px monospace';
        ctx.fillText('https://intranet.empresa.local/painel', wx + 26, wy + 55);

        ctx.fillStyle = '#0F172A';
        ctx.font = 'bold 16px sans-serif';
        ctx.fillText('Portal Interno Corporativo', wx + 24, wy + 104);
        ctx.fillStyle = '#475569';
        ctx.font = '13px sans-serif';
        ctx.fillText('Sessão autenticada na rede corporativa · Acesso via vDesk.', wx + 24, wy + 130);
        ctx.fillText(`Última ação: ${st.lastClickNote}`, wx + 24, wy + 158);
      } else if (st.activeApp === 'terminal') {
        ctx.fillStyle = '#090B0E';
        ctx.fillRect(wx, wy + 34, ww, wh - 34);
        ctx.fillStyle = '#D1D5DB';
        ctx.font = '13px monospace';
        st.typedLines.slice(-14).forEach((line, idx) => {
          ctx.fillText(line, wx + 16, wy + 64 + idx * 20);
        });
      } else {
        ctx.fillStyle = '#0F172A';
        ctx.font = 'bold 13px sans-serif';
        ctx.fillText('Arquivos locais na estação:', wx + 20, wy + 68);
        ctx.fillStyle = '#475569';
        ctx.font = '12px monospace';
        Object.keys(st.fs)
          .slice(0, 9)
          .forEach((p, idx) => {
            ctx.fillText(`${st.fs[p].isDirectory ? '[DIR]' : '[ARQ]'} ${p}`, wx + 24, wy + 96 + idx * 22);
          });
      }
    } else {
      ctx.fillStyle = '#F3F4F6';
      ctx.font = 'bold 20px sans-serif';
      ctx.fillText('Monitor 2 (Estendido) — Painel Secundário', 44, 62);
      ctx.fillStyle = '#9CA3AF';
      ctx.font = '14px monospace';
      ctx.fillText(`Host: ${hostname} | Display: \\\\.\\DISPLAY2 (1920x1080)`, 44, 92);

      ctx.fillStyle = '#1E293B';
      ctx.fillRect(44, 120, w - 88, h - 200);
      ctx.fillStyle = '#E2E8F0';
      ctx.font = '14px sans-serif';
      ctx.fillText('Planilha de Roteirização e Operações', 68, 158);
      ctx.fillStyle = '#9CA3AF';
      ctx.font = '13px monospace';
      ctx.fillText(`Último evento remoto no Monitor 2: ${st.lastClickNote}`, 68, 192);
    }

    if (st.broadcastBanner) {
      ctx.fillStyle = '#10B981';
      ctx.fillRect(w / 2 - 240, 28, 480, 52);
      ctx.fillStyle = '#05130D';
      ctx.font = 'bold 13px sans-serif';
      ctx.fillText(`AVISO TI VDESK: ${st.broadcastBanner}`, w / 2 - 224, 59);
    }

    ctx.fillStyle = '#090B0E';
    ctx.fillRect(0, h - 38, w, 38);
    ctx.fillStyle = '#10B981';
    ctx.fillRect(10, h - 30, 24, 22);
    ctx.fillStyle = '#D1D5DB';
    ctx.font = '12px monospace';
    ctx.fillText(new Date().toLocaleTimeString('pt-BR'), w - 84, h - 15);
    ctx.fillText(`Monitor ${monitorIdx + 1}`, 48, h - 15);

    const cx = Math.round(st.cursorX * w);
    const cy = Math.round(st.cursorY * h);
    ctx.beginPath();
    ctx.arc(cx, cy, 6, 0, Math.PI * 2);
    ctx.fillStyle = '#10B981';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#FFFFFF';
    ctx.stroke();
  };

  const listVirtualDir = (requestedPath?: string) => {
    const fsMap = stateRef.current.fs;
    const currentPath =
      requestedPath && fsMap[requestedPath]?.isDirectory
        ? requestedPath
        : 'C:\\Users\\lucas.ferreira';
    const prefix = currentPath.endsWith('\\') ? currentPath : `${currentPath}\\`;
    const entries: RemoteFileEntry[] = [];

    for (const [fullPath, item] of Object.entries(fsMap)) {
      if (!fullPath.startsWith(prefix)) continue;
      const rest = fullPath.slice(prefix.length);
      if (!rest || rest.includes('\\')) continue;
      entries.push({
        name: rest,
        path: fullPath,
        isDirectory: item.isDirectory,
        size: item.isDirectory ? 0 : item.content.length,
        modifiedAt: item.modifiedAt,
      });
    }

    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const parts = currentPath.split('\\').filter(Boolean);
    const parentPath =
      parts.length <= 1
        ? null
        : parts.length === 2
          ? `${parts[0]}\\`
          : parts.slice(0, -1).join('\\');

    return {
      currentPath,
      parentPath,
      drives: ['C:\\'],
      entries,
    };
  };

  const startAgent = () => {
    authErrorRef.current = null;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws/agent`);
    wsRef.current = ws;
    setStatusMsg('Conectando ao servidor vDesk...');

    let frameLoop: ReturnType<typeof setInterval> | null = null;
    let thumbLoop: ReturnType<typeof setInterval> | null = null;

    const sendCanvasFrame = (isThumb: boolean) => {
      if (!canvasRef.current || ws.readyState !== WebSocket.OPEN) return;
      drawDesktopFrame(isThumb ? 0 : activeMonitorRef.current);
      const q = isThumb ? 0.45 : qualityRef.current === 'high' ? 0.85 : qualityRef.current === 'balanced' ? 0.68 : 0.45;
      const dataUrl = canvasRef.current.toDataURL('image/jpeg', q);
      if (isThumb) {
        ws.send(JSON.stringify({ type: 'agent:thumbnail', dataUrl }));
      } else {
        ws.send(
          JSON.stringify({
            type: 'agent:frame',
            monitorIndex: activeMonitorRef.current,
            width: canvasRef.current.width,
            height: canvasRef.current.height,
            dataUrl,
            timestamp: Date.now(),
          })
        );
      }
    };

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'agent:auth',
          enrollmentKey: enrollmentKey.trim(),
          machineId: `wks-test-${hostname.toLowerCase().replace(/[^a-z0-9-]/g, '')}`,
          hostname: hostname.trim() || 'VDSK-TEST-01',
          groupName,
          os: 'Windows 11 Pro 24H2',
          arch: 'x64',
          localIp: '192.168.10.42',
          windowsUser: windowsUser.trim() || 'usuario.vdesk',
          agentVersion: '2.0.0',
          monitors: [
            { index: 0, name: 'DISPLAY1', width: 1280, height: 720, primary: true },
            { index: 1, name: 'DISPLAY2', width: 1280, height: 720, primary: false },
          ],
          locked: stateRef.current.locked,
        })
      );
    };

    ws.onmessage = (evt) => {
      const msg = JSON.parse(evt.data as string) as Record<string, unknown>;
      if (msg.type === 'server:auth_ok') {
        const rawCode = typeof msg.accessCode === 'string' ? msg.accessCode.replace(/\D+/g, '') : '';
        const fmtCode =
          rawCode.length === 9
            ? `${rawCode.slice(0, 3)} ${rawCode.slice(3, 6)} ${rawCode.slice(6, 9)}`
            : '';
        setConnected(true);
        setStatusMsg(fmtCode ? `Agente ativo · ID de Acesso: ${fmtCode}` : 'Agente ativo em segundo plano');
        sendCanvasFrame(true);
        thumbLoop = setInterval(() => {
          if (!streamingRef.current) sendCanvasFrame(true);
        }, 5000);
      } else if (msg.type === 'server:auth_error') {
        const errText = String(msg.error || 'Chave recusada');
        authErrorRef.current = errText;
        setStatusMsg(errText);
      } else if (msg.type === 'server:session_attach') {
        streamingRef.current = true;
        setInSession(true);
        activeMonitorRef.current = Number(msg.monitorIndex || 0);
        qualityRef.current = (msg.quality as QualityPreset) || 'balanced';
        if (frameLoop) clearInterval(frameLoop);
        frameLoop = setInterval(() => sendCanvasFrame(false), 120);
      } else if (msg.type === 'server:session_config') {
        if (typeof msg.monitorIndex === 'number') activeMonitorRef.current = msg.monitorIndex;
        if (typeof msg.quality === 'string') qualityRef.current = msg.quality as QualityPreset;
        sendCanvasFrame(false);
      } else if (msg.type === 'server:session_detach') {
        streamingRef.current = false;
        setInSession(false);
        if (frameLoop) clearInterval(frameLoop);
        frameLoop = null;
      } else if (msg.type === 'server:input') {
        const event = msg.event as RemoteInputEvent;
        const st = stateRef.current;
        if (event.type === 'mousemove') {
          st.cursorX = event.x;
          st.cursorY = event.y;
        } else if (event.type === 'mousedown') {
          st.cursorX = event.x;
          st.cursorY = event.y;
          const px = Math.round(event.x * 960);
          const py = Math.round(event.y * 540);
          st.lastClickNote = `Clique ${event.button} em (${px}, ${py})`;
          if (event.monitorIndex === 0 && px >= 20 && px <= 84) {
            if (py >= 40 && py <= 105) st.activeApp = 'erp';
            else if (py >= 120 && py <= 185) st.activeApp = 'browser';
            else if (py >= 200 && py <= 265) st.activeApp = 'terminal';
            else if (py >= 280 && py <= 345) st.activeApp = 'explorer';
          }
        } else if (event.type === 'keydown') {
          if (event.key === 'Enter') {
            st.typedLines.push('C:\\Users\\lucas.ferreira> ');
          } else if (event.key === 'Backspace') {
            const last = st.typedLines[st.typedLines.length - 1] || '';
            if (last.length > 26) {
              st.typedLines[st.typedLines.length - 1] = last.slice(0, -1);
            }
          } else if (event.key.length === 1) {
            const last = st.typedLines[st.typedLines.length - 1] || 'C:\\> ';
            st.typedLines[st.typedLines.length - 1] = last + event.key;
            st.lastClickNote = `Tecla digitada: "${event.key}"`;
          }
        } else if (event.type === 'special_key') {
          if (event.combo === 'win_l' || event.combo === 'switch_user') st.locked = true;
          else if (event.combo === 'win_e') st.activeApp = 'explorer';
          else if (event.combo === 'win_r' || event.combo === 'ctrl_alt_del' || event.combo === 'task_mgr') {
            st.activeApp = 'terminal';
            st.typedLines.push(`[SYSTEM] Atalho ${event.combo} executado pelo Administrador de TI.`);
          } else {
            st.lastClickNote = `Atalho remoto: ${event.combo}`;
          }
        } else if (event.type === 'clipboard_set') {
          st.clipboardText = event.text;
          st.lastClickNote = `Clipboard atualizado: "${event.text.slice(0, 32)}"`;
        } else if (event.type === 'clipboard_get') {
          ws.send(JSON.stringify({ type: 'agent:clipboard', text: st.clipboardText }));
        } else if (event.type === 'launch_app') {
          if (event.app === 'browser') st.activeApp = 'browser';
          else if (event.app === 'explorer') st.activeApp = 'explorer';
          else if (event.app === 'terminal' || event.app === 'taskmgr') st.activeApp = 'terminal';
          st.lastClickNote = `Aplicativo iniciado: ${event.app}`;
        }
        if (streamingRef.current) sendCanvasFrame(false);
      } else if (msg.type === 'server:fs_list') {
        const listing = listVirtualDir(typeof msg.path === 'string' ? msg.path : undefined);
        ws.send(
          JSON.stringify({
            type: 'agent:fs_list_result',
            requestId: msg.requestId,
            targetAdminId: msg.targetAdminId,
            ...listing,
          })
        );
      } else if (msg.type === 'server:fs_download') {
        const filePath = String(msg.path || '');
        const item = stateRef.current.fs[filePath];
        if (!item || item.isDirectory) {
          ws.send(
            JSON.stringify({
              type: 'agent:fs_download_result',
              requestId: msg.requestId,
              targetAdminId: msg.targetAdminId,
              filePath,
              fileName: filePath.split('\\').pop() || 'arquivo',
              dataBase64: '',
              size: 0,
              error: 'Arquivo não encontrado.',
            })
          );
        } else {
          const b64 = btoa(unescape(encodeURIComponent(item.content)));
          ws.send(
            JSON.stringify({
              type: 'agent:fs_download_result',
              requestId: msg.requestId,
              targetAdminId: msg.targetAdminId,
              filePath,
              fileName: filePath.split('\\').pop() || 'arquivo',
              dataBase64: b64,
              size: item.content.length,
            })
          );
        }
      } else if (msg.type === 'server:fs_upload') {
        const dirPath = String(msg.dirPath || 'C:\\Users\\lucas.ferreira\\Desktop');
        const fileName = String(msg.fileName || 'arquivo.txt');
        const destPath = `${dirPath.replace(/\\$/, '')}\\${fileName}`;
        let decoded = '';
        try {
          decoded = decodeURIComponent(escape(atob(String(msg.dataBase64 || ''))));
        } catch {
          decoded = '[Conteudo binario]';
        }
        stateRef.current.fs[destPath] = {
          isDirectory: false,
          content: decoded,
          modifiedAt: new Date().toISOString(),
        };
        ws.send(
          JSON.stringify({
            type: 'agent:fs_action_result',
            requestId: msg.requestId,
            targetAdminId: msg.targetAdminId,
            action: 'upload',
            path: destPath,
            ok: true,
          })
        );
      } else if (msg.type === 'server:fs_delete') {
        const targetPath = String(msg.path || '');
        for (const k of Object.keys(stateRef.current.fs)) {
          if (k === targetPath || k.startsWith(`${targetPath}\\`)) {
            delete stateRef.current.fs[k];
          }
        }
        ws.send(
          JSON.stringify({
            type: 'agent:fs_action_result',
            requestId: msg.requestId,
            targetAdminId: msg.targetAdminId,
            action: 'delete',
            path: targetPath,
            ok: true,
          })
        );
      } else if (msg.type === 'server:fs_mkdir') {
        const targetPath = String(msg.path || '');
        stateRef.current.fs[targetPath] = {
          isDirectory: true,
          content: '',
          modifiedAt: new Date().toISOString(),
        };
        ws.send(
          JSON.stringify({
            type: 'agent:fs_action_result',
            requestId: msg.requestId,
            targetAdminId: msg.targetAdminId,
            action: 'mkdir',
            path: targetPath,
            ok: true,
          })
        );
      } else if (msg.type === 'server:fs_open') {
        stateRef.current.activeApp = 'explorer';
        stateRef.current.lastClickNote = `Arquivo aberto: ${String(msg.path || '')}`;
        ws.send(
          JSON.stringify({
            type: 'agent:fs_action_result',
            requestId: msg.requestId,
            targetAdminId: msg.targetAdminId,
            action: 'open',
            path: String(msg.path || ''),
            ok: true,
          })
        );
        if (streamingRef.current) sendCanvasFrame(false);
      } else if (msg.type === 'server:exec') {
        const command = String(msg.command || '').trim();
        const lower = command.toLowerCase();
        let stdout = '';
        if (lower === 'ipconfig') {
          stdout = 'Adaptador Ethernet Corporate-LAN:\r\n   IPv4: 192.168.10.42\r\n   Máscara: 255.255.255.0\r\n   Gateway: 192.168.10.1';
        } else if (lower === 'whoami') {
          stdout = `empresa\\${windowsUser}`;
        } else if (lower === 'hostname') {
          stdout = hostname;
        } else if (lower === 'dir' || lower === 'ls') {
          stdout = Object.keys(stateRef.current.fs).join('\r\n');
        } else if (lower === 'tasklist') {
          stdout = stateRef.current.processes.map((p) => `${p.pid}\t${p.name}\t${p.memoryMb} MB`).join('\r\n');
        } else {
          stdout = `Comando "${command}" executado na estação de teste (${hostname}).`;
        }
        stateRef.current.typedLines.push(`C:\\Users\\${windowsUser}> ${command}`, stdout.split('\n')[0] || '');
        ws.send(
          JSON.stringify({
            type: 'agent:exec_result',
            requestId: msg.requestId,
            targetAdminId: msg.targetAdminId,
            command,
            cwd: `C:\\Users\\${windowsUser}`,
            stdout,
            stderr: '',
            exitCode: 0,
          })
        );
        if (streamingRef.current) sendCanvasFrame(false);
      } else if (msg.type === 'server:processes_list') {
        ws.send(
          JSON.stringify({
            type: 'agent:processes_result',
            requestId: msg.requestId,
            targetAdminId: msg.targetAdminId,
            processes: stateRef.current.processes,
          })
        );
      } else if (msg.type === 'server:process_kill') {
        const pid = Number(msg.pid || 0);
        stateRef.current.processes = stateRef.current.processes.filter((p) => p.pid !== pid);
        ws.send(
          JSON.stringify({
            type: 'agent:processes_result',
            requestId: msg.requestId,
            targetAdminId: msg.targetAdminId,
            processes: stateRef.current.processes,
          })
        );
      } else if (msg.type === 'server:command') {
        const action = msg.action as BatchActionType;
        if (action === 'lock') {
          stateRef.current.locked = true;
          sendCanvasFrame(true);
        } else if (action === 'unlock') {
          stateRef.current.locked = false;
          sendCanvasFrame(true);
        } else if (action === 'broadcast_message') {
          stateRef.current.broadcastBanner = String(msg.message || '');
          setTimeout(() => {
            stateRef.current.broadcastBanner = null;
          }, 8000);
        } else if (action === 'request_thumbnails') {
          sendCanvasFrame(true);
        } else if (action === 'reboot_os' || action === 'shutdown_os') {
          stateRef.current.lastClickNote = `Energia solicitada: ${action}`;
        }
        if (streamingRef.current) {
          sendCanvasFrame(false);
        } else {
          sendCanvasFrame(true);
        }
      }
    };

    ws.onclose = () => {
      if (frameLoop) clearInterval(frameLoop);
      if (thumbLoop) clearInterval(thumbLoop);
      streamingRef.current = false;
      setConnected(false);
      setInSession(false);
      setStatusMsg(authErrorRef.current || 'Desconectado');
    };
  };

  const stopAgent = () => {
    wsRef.current?.close();
    wsRef.current = null;
  };

  useEffect(() => {
    return () => {
      wsRef.current?.close();
    };
  }, []);

  return (
    <div className="bg-[#13161D] border border-[#222733] rounded-xl p-6 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-[#F3F4F6]">
            Estação de Teste em Tempo Real (WebSocket Real)
          </h3>
          <p className="text-xs text-[#9CA3AF] mt-0.5">
            Conecta uma estação virtual real via protocolo <code className="font-mono text-[#34D399]">/ws/agent</code> com 2 monitores, arquivos, terminal e processos para validar todo o controle aqui no navegador.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {connected ? (
            <button
              onClick={stopAgent}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#F3F4F6] bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] rounded-lg cursor-pointer whitespace-nowrap"
            >
              <PowerOff className="w-3.5 h-3.5 text-[#EF4444]" />
              <span>Desligar Estação Teste</span>
            </button>
          ) : (
            <button
              onClick={startAgent}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] rounded-lg cursor-pointer whitespace-nowrap"
            >
              <Power className="w-3.5 h-3.5" />
              <span>Conectar Estação Teste</span>
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div>
          <label className="block text-xs font-semibold text-[#D1D5DB] mb-1">Hostname</label>
          <input
            type="text"
            disabled={connected}
            value={hostname}
            onChange={(e) => setHostname(e.target.value)}
            className="w-full px-3 py-1.5 text-xs font-mono bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] rounded-lg disabled:opacity-50"
          />
        </div>
        <div>
          <label className="block text-xs font-semibold text-[#D1D5DB] mb-1">Usuário Windows</label>
          <input
            type="text"
            disabled={connected}
            value={windowsUser}
            onChange={(e) => setWindowsUser(e.target.value)}
            className="w-full px-3 py-1.5 text-xs font-mono bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] rounded-lg disabled:opacity-50"
          />
        </div>
        <div>
          <label className="block text-xs font-semibold text-[#D1D5DB] mb-1">Setor</label>
          <select
            disabled={connected}
            value={groupName}
            onChange={(e) => setGroupName(e.target.value)}
            className="w-full px-3 py-1.5 text-xs bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] rounded-lg disabled:opacity-50"
          >
            {groups.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        </div>
      </div>

      {enrollmentKeyRequired && (
        <div>
          <label className="block text-xs font-semibold text-[#D1D5DB] mb-1">
            Chave de enrollment (AGENT_ENROLLMENT_KEY)
          </label>
          <input
            type="password"
            disabled={connected}
            value={enrollmentKey}
            onChange={(e) => setEnrollmentKey(e.target.value)}
            placeholder="Obrigatória neste servidor para autorizar a estação de teste"
            className="w-full px-3 py-1.5 text-xs font-mono bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg disabled:opacity-50"
          />
        </div>
      )}

      <div className="flex items-center justify-between text-xs text-[#9CA3AF] border-t border-[#222733] pt-3">
        <span className="inline-flex items-center gap-1.5">
          <Monitor className="w-3.5 h-3.5 text-[#10B981]" />
          <span>
            Status do agente: <strong className="text-[#F3F4F6]">{statusMsg}</strong>
            {inSession && ' · Administrador conectado'}
          </span>
        </span>
        <span className="font-mono text-[#6B7280]">2 monitores virtuais (1280×720)</span>
      </div>

      <canvas ref={canvasRef} width={960} height={540} className="hidden" />
    </div>
  );
};
