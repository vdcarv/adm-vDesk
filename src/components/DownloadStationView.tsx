import React, { useState } from 'react';
import {
  CheckCircle2,
  Download,
  FileCode2,
  FolderPlus,
  Monitor,
  Package,
  Server,
  Trash2,
} from 'lucide-react';
import type { GroupRecord } from '../../shared/protocol.ts';
import { VDeskIconMark } from './VDeskLogo.tsx';

interface DownloadStationViewProps {
  groups: GroupRecord[];
  isWindowsServer: boolean;
  onDownloadFullInstaller: (groupName: string) => Promise<void>;
  onDownloadInstaller: (groupName: string) => Promise<void>;
  onDownloadPanelExe: () => Promise<void>;
  onDownloadServerInstaller: () => Promise<void>;
  onDownloadExeBuilder: (groupName: string) => Promise<void>;
  onDownloadUninstaller: () => Promise<void>;
  onCreateGroup: (name: string, description: string) => Promise<string | null>;
}

export const DownloadStationView: React.FC<DownloadStationViewProps> = ({
  groups,
  isWindowsServer,
  onDownloadFullInstaller,
  onDownloadInstaller,
  onDownloadPanelExe,
  onDownloadServerInstaller,
  onDownloadExeBuilder,
  onDownloadUninstaller,
  onCreateGroup,
}) => {
  const [selectedGroup, setSelectedGroup] = useState(
    groups[0]?.name || 'Matriz — Administrativo'
  );
  const [downloadingKey, setDownloadingKey] = useState<'full' | 'station' | 'panel' | 'server' | 'exe' | 'uninstall' | null>(null);
  const [downloadedMsg, setDownloadedMsg] = useState<string | null>(null);

  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupDesc, setNewGroupDesc] = useState('');
  const [groupError, setGroupError] = useState<string | null>(null);

  const runDownload = async (
    key: 'full' | 'station' | 'panel' | 'server' | 'exe' | 'uninstall',
    fn: () => Promise<void>,
    msg: string
  ) => {
    setDownloadingKey(key);
    try {
      await fn();
      setDownloadedMsg(msg);
      setTimeout(() => setDownloadedMsg(null), 5000);
    } finally {
      setDownloadingKey(null);
    }
  };

  const handleAddGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    setGroupError(null);
    const err = await onCreateGroup(newGroupName, newGroupDesc);
    if (err) {
      setGroupError(err);
    } else {
      setNewGroupName('');
      setNewGroupDesc('');
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <div className="lg:col-span-7 space-y-6">
        <div className="bg-[#13161D] border border-[#222733] rounded-xl p-7 space-y-6">
          <div className="flex items-start gap-4">
            <VDeskIconMark size={52} className="shrink-0" />
            <div>
              <h3 className="text-lg font-bold text-[#F3F4F6]">
                Instaladores vDesk Acesso Remoto (Computadores & Servidor)
              </h3>
              <p className="text-sm text-[#9CA3AF] mt-1 leading-relaxed">
                {isWindowsServer
                  ? 'Servidor Windows detectado: clique abaixo para baixar diretamente os executáveis (.exe) compilados na hora com o endereço deste servidor, sem chave e sem IP.'
                  : 'Baixe os instaladores já pré-configurados com o endereço deste servidor — sem chave e sem digitar IP. Também é possível gerar os 3 executáveis nativos (.exe) diretamente no Windows.'}
              </p>
            </div>
          </div>

          <div className="border-t border-[#222733] pt-5 space-y-4">
            <div className="bg-[#0C0E13] border border-[#273140] rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="space-y-1">
                <p className="text-sm font-bold text-[#F3F4F6]">
                  Instalador Completo (Baixar Tudo em 1 Arquivo — Sem ZIP)
                </p>
                <p className="text-xs text-[#9CA3AF] leading-relaxed">
                  Empacota o projeto inteiro, instala Node.js e dependências, configura o servidor e gera todos os executáveis (<span className="font-mono text-[#34D399]">.exe</span>) automaticamente com um clique.
                </p>
              </div>
              <button
                onClick={() =>
                  void runDownload(
                    'full',
                    () => onDownloadFullInstaller(selectedGroup),
                    'vDesk-Instalador-Completo.bat baixado — dê dois cliques para instalar tudo automaticamente sem precisar extrair ZIP.'
                  )
                }
                disabled={downloadingKey !== null}
                className="shrink-0 inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] disabled:opacity-60 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
              >
                <Package className="w-4 h-4 shrink-0" />
                <span>
                  {downloadingKey === 'full'
                    ? 'Empacotando tudo...'
                    : 'Baixar Instalador Completo'}
                </span>
              </button>
            </div>

            <div>
              <label
                htmlFor="station-group"
                className="block text-xs font-semibold text-[#D1D5DB] mb-1.5"
              >
                Setor padrão dos computadores (opcional)
              </label>
              <select
                id="station-group"
                value={selectedGroup}
                onChange={(e) => setSelectedGroup(e.target.value)}
                className="w-full sm:w-80 px-3.5 py-2 text-sm bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] rounded-lg focus:outline-none focus:border-[#10B981]"
              >
                {groups.map((g) => (
                  <option key={g.id} value={g.name}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                onClick={() =>
                  void runDownload(
                    'station',
                    () => onDownloadInstaller(selectedGroup),
                    isWindowsServer
                      ? 'vDesk-Estacao.exe baixado — execute nos computadores normais.'
                      : 'Instalador dos Computadores baixado — execute nos PCs dos usuários.'
                  )
                }
                disabled={downloadingKey !== null}
                className="inline-flex items-center justify-center gap-2 px-4 py-3 text-sm font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
              >
                <Download className="w-4 h-4 shrink-0" />
                <span>
                  {downloadingKey === 'station'
                    ? 'Compilando...'
                    : isWindowsServer
                      ? 'Baixar Computadores (.exe)'
                      : 'Instalar nos Computadores (.bat)'}
                </span>
              </button>

              {isWindowsServer ? (
                <button
                  onClick={() =>
                    void runDownload(
                      'panel',
                      onDownloadPanelExe,
                      'Instalar-vDesk-App.exe baixado — execute nos computadores da TI para instalar o App com atalho e desinstalador.'
                    )
                  }
                  disabled={downloadingKey !== null}
                  className="inline-flex items-center justify-center gap-2 px-4 py-3 text-sm font-semibold text-[#F3F4F6] bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
                >
                  <Monitor className="w-4 h-4 shrink-0 text-[#34D399]" />
                  <span>
                    {downloadingKey === 'panel'
                      ? 'Compilando...'
                      : 'Baixar Instalador App TI (.exe)'}
                  </span>
                </button>
              ) : (
                <button
                  onClick={() =>
                    void runDownload(
                      'server',
                      onDownloadServerInstaller,
                      'Configurador do Servidor baixado — execute na máquina servidora.'
                    )
                  }
                  disabled={downloadingKey !== null}
                  className="inline-flex items-center justify-center gap-2 px-4 py-3 text-sm font-semibold text-[#F3F4F6] bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
                >
                  <Server className="w-4 h-4 shrink-0 text-[#34D399]" />
                  <span>
                    {downloadingKey === 'server'
                      ? 'Compilando...'
                      : 'Configurar no Servidor (.bat)'}
                  </span>
                </button>
              )}
            </div>

            {isWindowsServer && (
              <button
                onClick={() =>
                  void runDownload(
                    'server',
                    onDownloadServerInstaller,
                    'vDesk-Servidor.exe baixado — execute direto no servidor Windows.'
                  )
                }
                disabled={downloadingKey !== null}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-[#D1D5DB] bg-[#0F1117] hover:bg-[#1A1E27] border border-[#222733] disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
              >
                <Server className="w-4 h-4 shrink-0 text-[#10B981]" />
                <span>
                  {downloadingKey === 'server'
                    ? 'Compilando...'
                    : 'Baixar Configurador do Servidor (.exe)'}
                </span>
              </button>
            )}

            {!isWindowsServer && (
              <div className="bg-[#0C0E13] border border-[#222733] rounded-xl p-4 space-y-3">
                <div>
                  <p className="text-sm font-bold text-[#F3F4F6]">
                    Gerar Executáveis Nativos (.EXE) com Ícone vDesk
                  </p>
                  <p className="text-xs text-[#9CA3AF] mt-0.5 leading-relaxed">
                    Baixe e execute em qualquer Windows para compilar automaticamente (sem instalar programas extras) os três executáveis na Área de Trabalho:
                    {' '}
                    <span className="font-mono text-[#34D399]">vDesk-Estacao.exe</span>
                    {' '}(PCs normais),{' '}
                    <span className="font-mono text-[#34D399]">vDesk-App.exe</span>
                    {' '}(App da TI) e{' '}
                    <span className="font-mono text-[#34D399]">vDesk-Servidor.exe</span>.
                  </p>
                </div>
                <button
                  onClick={() =>
                    void runDownload(
                      'exe',
                      () => onDownloadExeBuilder(selectedGroup),
                      'Gerador de .EXE baixado — dê dois cliques no Windows para criar os executáveis na Área de Trabalho.'
                    )
                  }
                  disabled={downloadingKey !== null}
                  className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-[#F3F4F6] bg-[#1A1E27] border border-[#2D3342] hover:border-[#10B981] hover:text-[#34D399] disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
                >
                  <FileCode2 className="w-4 h-4 text-[#10B981]" />
                  <span>
                    {downloadingKey === 'exe'
                      ? 'Empacotando compilador...'
                      : 'Baixar Gerador de .EXE (Computadores + App + Servidor)'}
                  </span>
                </button>
              </div>
            )}

            <div className="bg-[#0C0E13] border border-[#2D2228] rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="space-y-1">
                <p className="text-sm font-bold text-[#F3F4F6]">
                  Desinstalador Total do vDesk (.bat)
                </p>
                <p className="text-xs text-[#9CA3AF] leading-relaxed">
                  Remove por completo processos, tarefas agendadas, registros, atalhos e pastas do agente/app para fazer uma reinstalação ou atualização limpa.
                </p>
              </div>
              <button
                onClick={() =>
                  void runDownload(
                    'uninstall',
                    onDownloadUninstaller,
                    'vDesk-Desinstalador-Total.bat baixado — execute como administrador nos PCs para limpar tudo antes de atualizar.'
                  )
                }
                disabled={downloadingKey !== null}
                className="shrink-0 inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-[#FCA5A5] bg-[#1F1417] hover:bg-[#2B191E] border border-[#5B252E] disabled:opacity-60 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
              >
                <Trash2 className="w-4 h-4 shrink-0" />
                <span>
                  {downloadingKey === 'uninstall'
                    ? 'Gerando...'
                    : 'Baixar Desinstalador Total'}
                </span>
              </button>
            </div>

            {downloadedMsg && (
              <div className="flex items-center gap-2 text-xs font-medium text-[#34D399]">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{downloadedMsg}</span>
              </div>
            )}
          </div>

          <div className="border-t border-[#222733] pt-5 grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs text-[#9CA3AF]">
            <div>
              <p className="font-semibold text-[#F3F4F6]">Nos Computadores Normais (vDesk-Estacao.exe)</p>
              <p className="mt-1">
                Instalador com identidade vDesk (ou silencioso com <code className="font-mono text-[#34D399]">/S</code>) que configura inicialização automática e conecta direto na Grade ao Vivo da TI.
              </p>
            </div>
            <div>
              <p className="font-semibold text-[#F3F4F6]">Nos PCs da TI (Instalar-vDesk-App.exe)</p>
              <p className="mt-1">
                Instalador completo (ou silencioso com <code className="font-mono text-[#34D399]">/S</code>) que instala o App nativo, cria atalhos na Área de Trabalho e Menu Iniciar e registra em Aplicativos Instalados.
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Organizational Sectors Management */}
      <div className="lg:col-span-5 bg-[#13161D] border border-[#222733] rounded-xl p-6 space-y-4">
        <div className="flex items-center gap-2">
          <FolderPlus className="w-4 h-4 text-[#10B981]" />
          <h3 className="text-sm font-bold text-[#F3F4F6]">Setores da Empresa</h3>
        </div>
        <p className="text-xs text-[#9CA3AF]">
          Organize as estações conectadas por departamento ou filial.
        </p>

        <form onSubmit={handleAddGroup} className="space-y-2.5">
          <input
            type="text"
            required
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.target.value)}
            placeholder="Nome do setor (ex.: Pátio & Manutenção)"
            className="w-full px-3 py-2 text-xs bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:border-[#10B981]"
          />
          <input
            type="text"
            value={newGroupDesc}
            onChange={(e) => setNewGroupDesc(e.target.value)}
            placeholder="Descrição opcional"
            className="w-full px-3 py-2 text-xs bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:border-[#10B981]"
          />
          {groupError && <p className="text-xs text-[#FCA5A5]">{groupError}</p>}
          <button
            type="submit"
            className="w-full py-2 text-xs font-bold bg-[#10B981] hover:bg-[#34D399] text-[#05130D] rounded-lg cursor-pointer transition-colors"
          >
            Adicionar Setor
          </button>
        </form>

        <ul className="divide-y divide-[#1E232E] text-xs">
          {groups.map((g) => (
            <li key={g.id} className="py-2 flex items-center justify-between gap-2">
              <div>
                <p className="font-semibold text-[#F3F4F6]">{g.name}</p>
                {g.description && <p className="text-[#9CA3AF]">{g.description}</p>}
              </div>
              <Monitor className="w-3.5 h-3.5 text-[#4B5563] shrink-0" />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
};
