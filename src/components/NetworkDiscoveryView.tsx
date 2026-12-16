import React, { useMemo, useState } from 'react';
import {
  Network,
  Radar,
  Search,
  ArrowUpRight,
  Download,
  RefreshCw,
  Copy,
  Check,
} from 'lucide-react';
import type {
  MachineRecord,
  NetworkDeviceRecord,
  NetworkSubnetInfo,
} from '../../shared/protocol.ts';

interface NetworkDiscoveryViewProps {
  subnets: NetworkSubnetInfo[];
  devices: NetworkDeviceRecord[];
  machines: MachineRecord[];
  scanning: boolean;
  scanError: string | null;
  onScanNetwork: (cidr?: string) => Promise<void>;
  onConnectMachine: (machine: MachineRecord) => void;
  onNavigateToDeployment: () => void;
}

const PORT_NAMES: Record<number, string> = {
  445: 'SMB',
  3389: 'RDP',
  135: 'RPC',
  22: 'SSH',
  5900: 'VNC',
  3000: 'vDesk',
};

const formatAccessCode = (code?: string | null): string => {
  const digits = String(code || '').replace(/\D+/g, '');
  if (digits.length === 9) {
    return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 9)}`;
  }
  return '';
};

export const NetworkDiscoveryView: React.FC<NetworkDiscoveryViewProps> = ({
  subnets,
  devices,
  machines,
  scanning,
  scanError,
  onScanNetwork,
  onConnectMachine,
  onNavigateToDeployment,
}) => {
  const [search, setSearch] = useState('');
  const [coverageFilter, setCoverageFilter] = useState<'all' | 'with_agent' | 'no_agent'>('all');
  const [customCidr, setCustomCidr] = useState('');
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  const handleCopyId = (rawCode: string) => {
    const formatted = formatAccessCode(rawCode);
    if (!formatted) return;
    navigator.clipboard?.writeText(formatted).catch(() => {});
    setCopiedCode(rawCode);
    setTimeout(() => setCopiedCode((curr) => (curr === rawCode ? null : curr)), 1600);
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const qDigits = q.replace(/\D+/g, '');
    return devices.filter((d) => {
      const hasAgent = d.agentStatus !== 'no_agent';
      if (coverageFilter === 'with_agent' && !hasAgent) return false;
      if (coverageFilter === 'no_agent' && hasAgent) return false;
      if (!q) return true;
      const matchedMachine = d.machineId
        ? machines.find((m) => m.id === d.machineId)
        : undefined;
      const code = d.accessCode || matchedMachine?.accessCode || '';
      return (
        d.ipAddress.toLowerCase().includes(q) ||
        d.hostname.toLowerCase().includes(q) ||
        d.macAddress.toLowerCase().includes(q) ||
        (d.windowsUser || '').toLowerCase().includes(q) ||
        d.subnet.toLowerCase().includes(q) ||
        (code && (code.includes(q) || (qDigits.length >= 3 && code.includes(qDigits))))
      );
    });
  }, [devices, machines, search, coverageFilter]);

  const stats = useMemo(() => {
    const total = devices.length;
    const withAgent = devices.filter((d) => d.agentStatus !== 'no_agent').length;
    const onlineAgent = devices.filter(
      (d) => d.agentStatus === 'agent_online' || d.agentStatus === 'agent_in_session'
    ).length;
    return { total, withAgent, onlineAgent, missingAgent: total - withAgent };
  }, [devices]);

  const handleScanSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void onScanNetwork(customCidr.trim() || undefined);
  };

  const renderCoverageText = (d: NetworkDeviceRecord) => {
    switch (d.agentStatus) {
      case 'agent_in_session':
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#F59E0B]">
            <span className="w-2 h-2 rounded-full bg-[#F59E0B]" aria-hidden="true" />
            <span>Agente em Sessão</span>
          </span>
        );
      case 'agent_online':
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#22C55E]">
            <span className="w-2 h-2 rounded-full bg-[#22C55E]" aria-hidden="true" />
            <span>Agente Online</span>
          </span>
        );
      case 'agent_offline':
        return (
          <span className="inline-flex items-center gap-1.5 text-xs text-[#6B7280]">
            <span className="w-2 h-2 rounded-full bg-[#4B5563]" aria-hidden="true" />
            <span>Agente Offline</span>
          </span>
        );
      default:
        return <span className="text-xs text-[#F59E0B] font-medium">Sem Agente vDesk</span>;
    }
  };

  return (
    <div className="space-y-6">
      {/* Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#13161D] border border-[#222733] rounded-xl px-5 py-4">
          <p className="text-xs text-[#9CA3AF]">PCs e Nós na Rede</p>
          <p className="text-2xl font-bold text-[#F3F4F6] font-mono tabular-nums mt-1">
            {stats.total}
          </p>
        </div>
        <div className="bg-[#13161D] border border-[#222733] rounded-xl px-5 py-4">
          <p className="text-xs text-[#9CA3AF]">Prontos para Acesso Direto</p>
          <p className="text-2xl font-bold text-[#22C55E] font-mono tabular-nums mt-1">
            {stats.onlineAgent}
          </p>
        </div>
        <div className="bg-[#13161D] border border-[#222733] rounded-xl px-5 py-4">
          <p className="text-xs text-[#9CA3AF]">Sem Agente Instalado</p>
          <p className="text-2xl font-bold text-[#F59E0B] font-mono tabular-nums mt-1">
            {stats.missingAgent}
          </p>
        </div>
        <div className="bg-[#13161D] border border-[#222733] rounded-xl px-5 py-4">
          <p className="text-xs text-[#9CA3AF]">Sub-redes Locais do Servidor</p>
          <p className="text-xs font-mono text-[#D1D5DB] mt-2 truncate" title={subnets.map((s) => s.cidr).join(', ')}>
            {subnets.length > 0 ? subnets.map((s) => s.cidr).join(' · ') : 'Nenhuma interface IPv4'}
          </p>
        </div>
      </div>

      {/* Scan Controls & Filters */}
      <div className="bg-[#13161D] border border-[#222733] rounded-xl p-4 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative w-72">
              <Search className="w-4 h-4 text-[#6B7280] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar IP, ID, hostname, MAC ou usuário..."
                className="w-full pl-9 pr-3 py-2 text-sm bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:border-[#10B981]"
              />
            </div>

            <div className="flex items-center gap-1 p-1 bg-[#0C0E13] border border-[#222733] rounded-lg">
              {(
                [
                  { id: 'all', label: 'Todos na Rede' },
                  { id: 'with_agent', label: 'Com Agente' },
                  { id: 'no_agent', label: 'Sem Agente' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setCoverageFilter(tab.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    coverageFilter === tab.id
                      ? 'bg-[#222733] text-[#F3F4F6]'
                      : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <form onSubmit={handleScanSubmit} className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={customCidr}
              onChange={(e) => setCustomCidr(e.target.value)}
              placeholder={subnets[0]?.cidr ? `Sub-rede (padrão ${subnets[0].cidr})` : 'Ex.: 192.168.1.0/24'}
              className="w-56 px-3 py-2 text-xs font-mono bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:border-[#10B981]"
            />
            <button
              type="submit"
              disabled={scanning}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] disabled:opacity-60 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
            >
              {scanning ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Radar className="w-3.5 h-3.5" />
              )}
              <span>{scanning ? 'Varrendo Rede...' : 'Varrer Rede da Empresa'}</span>
            </button>
          </form>
        </div>

        {scanError && (
          <div className="px-3.5 py-2 text-xs font-medium text-[#FCA5A5] bg-[#2A1215] border border-[#7F1D1D] rounded-lg">
            {scanError}
          </div>
        )}
      </div>

      {/* Discovered Company Network Table */}
      <div className="bg-[#13161D] border border-[#222733] rounded-xl overflow-hidden">
        {filtered.length === 0 ? (
          <div className="p-12 text-center space-y-2">
            <Network className="w-8 h-8 text-[#4B5563] mx-auto" />
            <p className="text-sm font-semibold text-[#F3F4F6]">
              Nenhum dispositivo encontrado com os filtros atuais
            </p>
            <p className="text-xs text-[#9CA3AF]">
              Clique em Varrer Rede da Empresa ou informe a faixa IP corporativa (ex.: 192.168.1.0/24).
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#222733] bg-[#0F1117] text-xs font-semibold text-[#9CA3AF]">
                  <th className="py-3 px-4">Endereço IP</th>
                  <th className="py-3 px-4">Hostname / Usuário</th>
                  <th className="py-3 px-4">ID vDesk</th>
                  <th className="py-3 px-4">MAC Address</th>
                  <th className="py-3 px-4">Serviços Detectados</th>
                  <th className="py-3 px-4">Origem</th>
                  <th className="py-3 px-4">Cobertura vDesk</th>
                  <th className="py-3 px-4 text-right">Ação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E232E] text-xs">
                {filtered.map((d) => {
                  const matchedMachine = d.machineId
                    ? machines.find((m) => m.id === d.machineId)
                    : undefined;
                  const resolvedCode = d.accessCode || matchedMachine?.accessCode || '';
                  const formattedCode = formatAccessCode(resolvedCode);
                  const canConnect =
                    Boolean(matchedMachine) &&
                    (d.agentStatus === 'agent_online' || d.agentStatus === 'agent_in_session');

                  return (
                    <tr key={d.ipAddress} className="hover:bg-[#191D26] transition-colors">
                      <td className="py-3 px-4 font-mono tabular-nums font-semibold text-[#F3F4F6] whitespace-nowrap">
                        {d.ipAddress}
                      </td>
                      <td className="py-3 px-4">
                        <p className="font-semibold text-[#F3F4F6] font-mono">{d.hostname}</p>
                        {d.windowsUser && (
                          <p className="text-[#9CA3AF]">Usuário: {d.windowsUser}</p>
                        )}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        {formattedCode && d.agentStatus !== 'no_agent' ? (
                          <button
                            type="button"
                            onClick={() => handleCopyId(resolvedCode)}
                            title="Clique para copiar o ID de acesso"
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#0B1B15] border border-[#1E3A2F] hover:border-[#10B981] text-[#34D399] font-mono tabular-nums font-semibold transition-colors cursor-pointer"
                          >
                            <span>{formattedCode}</span>
                            {copiedCode === resolvedCode ? (
                              <Check className="w-3 h-3 text-[#34D399]" />
                            ) : (
                              <Copy className="w-3 h-3 opacity-75" />
                            )}
                          </button>
                        ) : (
                          <span className="text-[#4B5563]">—</span>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-[#9CA3AF] whitespace-nowrap">
                        {d.macAddress || '—'}
                      </td>
                      <td className="py-3 px-4 font-mono text-[#9CA3AF]">
                        {d.openPorts.length > 0
                          ? d.openPorts.map((p) => `${PORT_NAMES[p] || 'TCP'} (${p})`).join(' · ')
                          : 'ICMP/ARP'}
                      </td>
                      <td className="py-3 px-4 text-[#9CA3AF] whitespace-nowrap">
                        {d.discoverySource} · {d.subnet}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">{renderCoverageText(d)}</td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        {canConnect && matchedMachine ? (
                          <button
                            onClick={() => onConnectMachine(matchedMachine)}
                            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] rounded-lg transition-colors cursor-pointer"
                          >
                            <span>Acessar</span>
                            <ArrowUpRight className="w-3.5 h-3.5" />
                          </button>
                        ) : d.agentStatus === 'no_agent' ? (
                          <button
                            onClick={onNavigateToDeployment}
                            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-[#D1D5DB] bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] rounded-lg transition-colors cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5 text-[#10B981]" />
                            <span>Baixar vDesk</span>
                          </button>
                        ) : (
                          <span className="text-[#6B7280]">Agente offline</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
