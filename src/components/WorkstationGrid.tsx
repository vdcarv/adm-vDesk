import React, { useMemo, useState } from 'react';
import {
  Monitor,
  Search,
  Lock,
  Unlock,
  MessageSquare,
  RefreshCw,
  Trash2,
  Edit3,
  Check,
  X,
  ArrowUpRight,
  Plus,
  Shield,
  Copy,
  Download,
  Hash,
} from 'lucide-react';
import type {
  AgentUpdateWindowConfig,
  AlertRecord,
  AlertRuleConfig,
  BatchActionType,
  FailoverConfig,
  GroupRecord,
  MachineRecord,
} from '../../shared/protocol.ts';

function formatAccessCode(code?: string): string {
  const digits = String(code || '').replace(/\D+/g, '');
  if (digits.length === 9) {
    return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 9)}`;
  }
  return digits || '—';
}

interface WorkstationGridProps {
  mode: 'grid' | 'inventory';
  machines: MachineRecord[];
  groups: GroupRecord[];
  latestAgentVersion?: string;
  updateWindow?: AgentUpdateWindowConfig;
  onTriggerAgentUpdate?: (params: {
    machineIds?: string[];
    groupName?: string;
    forceOutsideWindow?: boolean;
  }) => Promise<void>;
  onSaveUpdateWindow?: (cfg: AgentUpdateWindowConfig) => Promise<void>;
  failoverConfig?: FailoverConfig;
  onSaveFailoverConfig?: (cfg: FailoverConfig) => Promise<string | null>;
  alerts?: AlertRecord[];
  alertRules?: AlertRuleConfig;
  onSaveAlertRules?: (rules: AlertRuleConfig) => Promise<void>;
  onWakeMachine?: (machineId: string) => Promise<{ ok: boolean; message: string }>;
  onConnectMachine: (machine: MachineRecord, requireConsent?: boolean) => void;
  onConnectByAccessCode: (rawCode: string, requireConsent?: boolean) => Promise<string | null>;
  onBatchAction: (machineIds: string[], action: BatchActionType, message?: string) => void;
  onUpdateMachine: (
    id: string,
    updates: { alias?: string; groupName?: string; requireConsent?: boolean }
  ) => Promise<void>;
  onDeleteMachine: (id: string) => Promise<void>;
  onNavigateToDeployment: () => void;
}

function compareAgentSemver(a: string, b: string): number {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
  }
  return 0;
}

const UPDATE_STATUS_LABELS: Record<string, { label: string; color: string }> = {
  pending: { label: 'pendente', color: 'text-[#FCD34D]' },
  downloading: { label: 'baixando', color: 'text-[#60A5FA]' },
  applying: { label: 'aplicando', color: 'text-[#A78BFA]' },
  ok: { label: 'ok', color: 'text-[#34D399]' },
  rollback: { label: 'rollback', color: 'text-[#FCA5A5]' },
  failed: { label: 'falha', color: 'text-[#FCA5A5]' },
};

export const WorkstationGrid: React.FC<WorkstationGridProps> = ({
  mode,
  machines,
  groups,
  latestAgentVersion = '',
  updateWindow,
  onTriggerAgentUpdate,
  onSaveUpdateWindow,
  failoverConfig,
  onSaveFailoverConfig,
  alerts = [],
  alertRules,
  onSaveAlertRules,
  onWakeMachine,
  onConnectMachine,
  onConnectByAccessCode,
  onBatchAction,
  onUpdateMachine,
  onDeleteMachine,
  onNavigateToDeployment,
}) => {
  const [search, setSearch] = useState('');
  const [selectedGroup, setSelectedGroup] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'online' | 'offline'>('all');
  const [askPermissionOnConnect, setAskPermissionOnConnect] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [broadcastText, setBroadcastText] = useState('');
  const [showBroadcastBox, setShowBroadcastBox] = useState(false);
  const [showFailoverBox, setShowFailoverBox] = useState(false);
  const [failoverUrlsInput, setFailoverUrlsInput] = useState('');
  const [failoverDelaySec, setFailoverDelaySec] = useState(30);
  const [failoverDwellSec, setFailoverDwellSec] = useState(60);
  const [failoverFeedback, setFailoverFeedback] = useState<string | null>(null);
  const [wolFeedback, setWolFeedback] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editAlias, setEditAlias] = useState('');
  const [editGroup, setEditGroup] = useState('');

  const [directIdInput, setDirectIdInput] = useState('');
  const [directConnecting, setDirectConnecting] = useState(false);
  const [directError, setDirectError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const qDigits = q.replace(/\D+/g, '');
    return machines.filter((m) => {
      if (selectedGroup !== 'all' && m.groupName !== selectedGroup) return false;
      if (statusFilter === 'online' && m.status === 'offline') return false;
      if (statusFilter === 'offline' && m.status !== 'offline') return false;
      if (!q) return true;
      return (
        m.hostname.toLowerCase().includes(q) ||
        m.alias.toLowerCase().includes(q) ||
        m.windowsUser.toLowerCase().includes(q) ||
        m.ipAddress.toLowerCase().includes(q) ||
        m.groupName.toLowerCase().includes(q) ||
        (m.accessCode && (m.accessCode.includes(q) || (qDigits.length >= 3 && m.accessCode.includes(qDigits))))
      );
    });
  }, [machines, search, selectedGroup, statusFilter]);

  const onlineFilteredIds = useMemo(
    () => filtered.filter((m) => m.status !== 'offline').map((m) => m.id),
    [filtered]
  );

  const effectiveTargetIds = useMemo(() => {
    const selectedOnline = Array.from(selectedIds).filter((id) =>
      onlineFilteredIds.includes(id)
    );
    return selectedOnline.length > 0 ? selectedOnline : onlineFilteredIds;
  }, [selectedIds, onlineFilteredIds]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const startEdit = (m: MachineRecord) => {
    setEditingId(m.id);
    setEditAlias(m.alias);
    setEditGroup(m.groupName);
  };

  const saveEdit = async (id: string) => {
    await onUpdateMachine(id, { alias: editAlias, groupName: editGroup });
    setEditingId(null);
  };

  const handleSendBroadcast = (e: React.FormEvent) => {
    e.preventDefault();
    if (!broadcastText.trim() || effectiveTargetIds.length === 0) return;
    onBatchAction(effectiveTargetIds, 'broadcast_message', broadcastText.trim());
    setBroadcastText('');
    setShowBroadcastBox(false);
  };

  const renderStatusText = (m: MachineRecord) => {
    if (m.status === 'in_session') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#F59E0B]">
          <span className="w-2 h-2 rounded-full bg-[#F59E0B]" aria-hidden="true" />
          <span>Em Sessão{m.activeAdminName ? ` · ${m.activeAdminName}` : ''}</span>
        </span>
      );
    }
    if (m.status === 'online') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#22C55E]">
          <span className="w-2 h-2 rounded-full bg-[#22C55E]" aria-hidden="true" />
          <span>Online{m.locked ? ' · Bloqueada' : ''}</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-[#6B7280]">
        <span className="w-2 h-2 rounded-full bg-[#4B5563]" aria-hidden="true" />
        <span>Offline</span>
      </span>
    );
  };

  const handleCopyAccessCode = (machineId: string, accessCode?: string) => {
    const fmt = formatAccessCode(accessCode);
    if (!fmt || fmt === '—') return;
    navigator.clipboard?.writeText(fmt).catch(() => {});
    setCopiedId(machineId);
    setTimeout(() => {
      setCopiedId((prev) => (prev === machineId ? null : prev));
    }, 1500);
  };

  const handleDirectIdChange = (raw: string) => {
    setDirectError(null);
    const digits = raw.replace(/\D+/g, '').slice(0, 9);
    if (digits.length > 6) {
      setDirectIdInput(`${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`);
    } else if (digits.length > 3) {
      setDirectIdInput(`${digits.slice(0, 3)} ${digits.slice(3)}`);
    } else {
      setDirectIdInput(digits);
    }
  };

  const handleSubmitDirectId = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!directIdInput.trim() || directConnecting) return;
    setDirectError(null);
    setDirectConnecting(true);
    try {
      const err = await onConnectByAccessCode(directIdInput, askPermissionOnConnect);
      if (err) {
        setDirectError(err);
      } else {
        setDirectIdInput('');
      }
    } finally {
      setDirectConnecting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* AnyDesk-style Quick Connect by 9-digit Access ID */}
      <div className="bg-[#13161D] border border-[#222733] rounded-xl p-4">
        <form
          onSubmit={(e) => void handleSubmitDirectId(e)}
          className="flex flex-col md:flex-row md:items-center justify-between gap-3"
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-[#0E241C] border border-[#10B981]/30 text-[#34D399] flex items-center justify-center shrink-0">
              <Hash className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-bold text-[#F3F4F6]">Conectar por ID de Acesso</h2>
              <p className="text-xs text-[#9CA3AF] truncate">
                Digite o ID de 9 dígitos exibido no vDesk do computador remoto (estilo AnyDesk)
              </p>
            </div>
          </div>

          <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0">
            <input
              type="text"
              inputMode="numeric"
              value={directIdInput}
              onChange={(e) => handleDirectIdChange(e.target.value)}
              placeholder="Ex: 482 915 037"
              className="w-48 px-3.5 py-2 text-sm font-mono font-bold tracking-wider bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] placeholder:font-normal placeholder:tracking-normal rounded-lg focus:outline-none focus:ring-2 focus:ring-[#10B981]/25 focus:border-[#10B981]"
            />
            <button
              type="submit"
              disabled={directConnecting || directIdInput.replace(/\D+/g, '').length < 9}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] disabled:bg-[#1C2029] disabled:text-[#4B5563] rounded-lg transition-colors cursor-pointer whitespace-nowrap"
            >
              <span>{directConnecting ? 'Conectando...' : 'Conectar por ID'}</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </form>
        {directError && (
          <p className="mt-2.5 text-xs font-medium text-[#FCA5A5]">{directError}</p>
        )}
      </div>

      {/* Toolbar: Search, Status Tabs, Group Filter */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative w-72">
            <Search className="w-4 h-4 text-[#6B7280] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar host, ID, usuário, IP ou setor..."
              className="w-full pl-9 pr-3 py-2 text-sm bg-[#13161D] border border-[#222733] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#10B981]/25 focus:border-[#10B981]"
            />
          </div>

          <div className="flex items-center gap-1 p-1 bg-[#0F1117] border border-[#222733] rounded-lg">
            {(['all', 'online', 'offline'] as const).map((st) => (
              <button
                key={st}
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                  statusFilter === st
                    ? 'bg-[#222733] text-[#F3F4F6]'
                    : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
                }`}
              >
                {st === 'all' ? 'Todas' : st === 'online' ? 'Online' : 'Offline'}
              </button>
            ))}
          </div>

          <select
            value={selectedGroup}
            onChange={(e) => setSelectedGroup(e.target.value)}
            aria-label="Filtrar por grupo"
            className="px-3 py-2 text-xs font-medium bg-[#13161D] border border-[#222733] rounded-lg text-[#F3F4F6] focus:outline-none focus:border-[#10B981]"
          >
            <option value="all">Todos os setores</option>
            {groups.map((g) => (
              <option key={g.id} value={g.name}>
                {g.name}
              </option>
            ))}
          </select>
        </div>

        {/* Batch Actions */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => onBatchAction(effectiveTargetIds, 'request_thumbnails')}
            disabled={effectiveTargetIds.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#13161D] border border-[#222733] text-[#D1D5DB] hover:bg-[#1B1F29] disabled:opacity-40 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Atualizar Miniaturas</span>
          </button>
          <button
            onClick={() => onBatchAction(effectiveTargetIds, 'lock')}
            disabled={effectiveTargetIds.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#13161D] border border-[#222733] text-[#D1D5DB] hover:bg-[#1B1F29] disabled:opacity-40 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
          >
            <Lock className="w-3.5 h-3.5" />
            <span>Bloquear ({effectiveTargetIds.length})</span>
          </button>
          <button
            onClick={() => onBatchAction(effectiveTargetIds, 'unlock')}
            disabled={effectiveTargetIds.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#13161D] border border-[#222733] text-[#D1D5DB] hover:bg-[#1B1F29] disabled:opacity-40 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
          >
            <Unlock className="w-3.5 h-3.5" />
            <span>Desbloquear</span>
          </button>
          <button
            onClick={() => setAskPermissionOnConnect((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              askPermissionOnConnect
                ? 'bg-[#2C210C] border-[#D97706] text-[#FCD34D]'
                : 'bg-[#13161D] border-[#222733] text-[#D1D5DB] hover:bg-[#1B1F29]'
            }`}
            title="Alternar se o usuário remoto precisa aceitar antes de iniciar o acesso"
          >
            <Shield className="w-3.5 h-3.5" />
            <span>{askPermissionOnConnect ? 'Pedir Permissão: Sim' : 'Pedir Permissão: Não'}</span>
          </button>
          <button
            onClick={() => setShowBroadcastBox((v) => !v)}
            disabled={effectiveTargetIds.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#13161D] border border-[#222733] text-[#D1D5DB] hover:bg-[#1B1F29] disabled:opacity-40 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
          >
            <MessageSquare className="w-3.5 h-3.5" />
            <span>Enviar Aviso</span>
          </button>
        </div>
      </div>

      {showBroadcastBox && (
        <form
          onSubmit={handleSendBroadcast}
          className="bg-[#13161D] border border-[#222733] rounded-xl p-4 flex flex-col sm:flex-row items-stretch sm:items-center gap-3"
        >
          <input
            type="text"
            value={broadcastText}
            onChange={(e) => setBroadcastText(e.target.value)}
            placeholder={`Mensagem corporativa para ${effectiveTargetIds.length} estação(ões) selecionada(s)...`}
            className="flex-1 px-3.5 py-2 text-sm bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:border-[#10B981]"
          />
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="submit"
              className="px-4 py-2 text-xs font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] rounded-lg transition-colors cursor-pointer whitespace-nowrap"
            >
              Disparar na Tela
            </button>
            <button
              type="button"
              onClick={() => setShowBroadcastBox(false)}
              className="px-3 py-2 text-xs font-medium text-[#9CA3AF] hover:text-[#F3F4F6] cursor-pointer whitespace-nowrap"
            >
              Cancelar
            </button>
          </div>
        </form>
      )}

      {/* Empty State */}
      {machines.length === 0 ? (
        <div className="bg-[#13161D] border border-[#222733] rounded-xl p-12 text-center max-w-2xl mx-auto">
          <div className="w-12 h-12 rounded-xl bg-[#1A1E27] border border-[#2D3342] text-[#10B981] flex items-center justify-center mx-auto mb-4">
            <Monitor className="w-6 h-6" />
          </div>
          <h3 className="text-lg font-bold text-[#F3F4F6]">Nenhuma estação conectada ainda</h3>
          <p className="text-sm text-[#9CA3AF] mt-1.5 leading-relaxed">
            Baixe e execute o vDesk nos computadores da empresa para que apareçam automaticamente online aqui — sem precisar inserir chaves ou IP.
          </p>
          <button
            onClick={onNavigateToDeployment}
            className="mt-6 inline-flex items-center gap-2 px-5 py-2.5 text-sm font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] rounded-lg transition-colors cursor-pointer whitespace-nowrap"
          >
            <Plus className="w-4 h-4" />
            <span>Baixar vDesk para Estações</span>
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="bg-[#13161D] border border-[#222733] rounded-xl p-10 text-center">
          <p className="text-sm font-medium text-[#9CA3AF]">
            Nenhuma estação corresponde aos filtros aplicados.
          </p>
        </div>
      ) : mode === 'grid' ? (
        /* Live Grid View */
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {filtered.map((m) => {
            const isOnline = m.status !== 'offline';
            const isSelected = selectedIds.has(m.id);
            return (
              <div
                key={m.id}
                className={`bg-[#13161D] border rounded-xl overflow-hidden transition-colors ${
                  isSelected ? 'border-[#10B981]' : 'border-[#222733]'
                }`}
              >
                {/* Live Monitor Thumbnail */}
                <div className="aspect-video bg-[#0A0C10] relative flex items-center justify-center overflow-hidden border-b border-[#222733]">
                  {isOnline && m.thumbnailDataUrl ? (
                    <img
                      src={m.thumbnailDataUrl}
                      alt={`Tela ao vivo de ${m.hostname}`}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="text-center px-4">
                      <Monitor className="w-8 h-8 text-[#374151] mx-auto mb-2" />
                      <p className="text-xs text-[#6B7280]">
                        {isOnline ? 'Aguardando miniatura da estação...' : 'Estação desconectada'}
                      </p>
                    </div>
                  )}

                  {m.locked && isOnline && (
                    <div className="absolute inset-0 bg-[#080A0D]/80 flex flex-col items-center justify-center text-[#F3F4F6] gap-2.5">
                      <Lock className="w-6 h-6 text-[#EF4444]" />
                      <span className="text-xs font-semibold">Tela Bloqueada pela TI</span>
                      <button
                        onClick={() => onBatchAction([m.id], 'unlock')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Unlock className="w-3.5 h-3.5" />
                        <span>Desbloquear</span>
                      </button>
                    </div>
                  )}

                  <label className="absolute top-2.5 left-2.5 inline-flex items-center justify-center w-6 h-6 bg-[#0B0D11]/75 border border-[#2D3342] rounded-md cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleSelect(m.id)}
                      aria-label={`Selecionar ${m.hostname}`}
                      className="accent-[#10B981] w-3.5 h-3.5 cursor-pointer"
                    />
                  </label>
                </div>

                {/* Workstation Info & Direct Connect */}
                <div className="p-4 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-bold text-[#F3F4F6] truncate">
                        {m.alias ? `${m.alias} (${m.hostname})` : m.hostname}
                      </h3>
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-xs text-[#34D399]">
                      <span className="font-mono font-bold tracking-wide">
                        ID {formatAccessCode(m.accessCode)}
                      </span>
                      {m.accessCode && (
                        <button
                          type="button"
                          onClick={() => handleCopyAccessCode(m.id, m.accessCode)}
                          title="Copiar ID de acesso"
                          className="p-0.5 text-[#9CA3AF] hover:text-[#34D399] transition-colors cursor-pointer"
                        >
                          {copiedId === m.id ? (
                            <Check className="w-3 h-3 text-[#34D399]" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                        </button>
                      )}
                    </div>
                    <p className="text-xs text-[#9CA3AF] mt-0.5 truncate">
                      {m.windowsUser || 'Sem usuário'} · <span className="font-mono">{m.ipAddress}</span> ·{' '}
                      {m.monitors.length || 1} {m.monitors.length > 1 ? 'monitores' : 'monitor'}
                    </p>
                    <div className="mt-1.5 flex items-center gap-2">
                      {renderStatusText(m)}
                      <span className="text-xs text-[#4B5563]">·</span>
                      <span className="text-xs text-[#9CA3AF] truncate">
                        {m.groupName}
                        {m.requireConsent ? ' · Pedir aceite' : ''}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {isOnline && (
                      <button
                        onClick={() => onBatchAction([m.id], m.locked ? 'unlock' : 'lock')}
                        title={m.locked ? 'Desbloquear estação' : 'Bloquear estação'}
                        className={`p-2 rounded-lg border transition-colors cursor-pointer ${
                          m.locked
                            ? 'bg-[#102E21] border-[#10B981] text-[#34D399] hover:bg-[#143D2B]'
                            : 'bg-[#0F1117] border-[#222733] text-[#9CA3AF] hover:text-[#F3F4F6] hover:bg-[#1B1F29]'
                        }`}
                      >
                        {m.locked ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                      </button>
                    )}
                    <button
                      onClick={() => onConnectMachine(m, askPermissionOnConnect)}
                      disabled={!isOnline}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] disabled:bg-[#1C2029] disabled:text-[#4B5563] rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <span>Acessar</span>
                      <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        /* High-Density Inventory Table */
        <div className="space-y-3">
          {latestAgentVersion && onTriggerAgentUpdate && (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 bg-[#13161D] border border-[#222733] rounded-xl text-xs">
              <div className="flex flex-wrap items-center gap-3 text-[#9CA3AF]">
                <span>
                  Agente atual: <strong className="font-mono text-[#34D399]">v{latestAgentVersion}</strong>
                </span>
                {updateWindow && onSaveUpdateWindow && (
                  <div className="flex items-center gap-2 border-l border-[#222733] pl-3">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={updateWindow.enabled}
                        onChange={(e) =>
                          void onSaveUpdateWindow({ ...updateWindow, enabled: e.target.checked })
                        }
                        className="accent-[#10B981] cursor-pointer"
                      />
                      <span>Janela de manutenção:</span>
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={23}
                      value={updateWindow.startHour}
                      onChange={(e) =>
                        void onSaveUpdateWindow({
                          ...updateWindow,
                          startHour: Math.max(0, Math.min(23, Number(e.target.value) || 0)),
                        })
                      }
                      aria-label="Hora inicial"
                      className="w-12 px-1.5 py-0.5 bg-[#0C0E13] border border-[#2D3342] rounded text-[#F3F4F6] font-mono text-center"
                    />
                    <span>h –</span>
                    <input
                      type="number"
                      min={0}
                      max={23}
                      value={updateWindow.endHour}
                      onChange={(e) =>
                        void onSaveUpdateWindow({
                          ...updateWindow,
                          endHour: Math.max(0, Math.min(23, Number(e.target.value) || 0)),
                        })
                      }
                      aria-label="Hora final"
                      className="w-12 px-1.5 py-0.5 bg-[#0C0E13] border border-[#2D3342] rounded text-[#F3F4F6] font-mono text-center"
                    />
                    <span>h</span>
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                {selectedGroup !== 'all' && (
                  <button
                    type="button"
                    onClick={() =>
                      void onTriggerAgentUpdate({ groupName: selectedGroup, forceOutsideWindow: true })
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#1B1F29] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] font-medium rounded-lg cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5 text-[#34D399]" />
                    <span>Atualizar grupo</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void onTriggerAgentUpdate({ forceOutsideWindow: true })}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#10B981]/15 hover:bg-[#10B981]/25 border border-[#10B981]/50 text-[#34D399] font-semibold rounded-lg cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Atualizar desatualizadas</span>
                </button>
                {onSaveFailoverConfig && failoverConfig && (
                  <button
                    type="button"
                    onClick={() => {
                      if (!showFailoverBox) {
                        setFailoverUrlsInput(failoverConfig.backupServerUrls.join('\n'));
                        setFailoverDelaySec(Math.round(failoverConfig.failoverDelayMs / 1000));
                        setFailoverDwellSec(Math.round(failoverConfig.primaryDwellMs / 1000));
                        setFailoverFeedback(null);
                      }
                      setShowFailoverBox((v) => !v);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#1B1F29] hover:bg-[#232836] border border-[#2D3342] text-[#D1D5DB] font-medium rounded-lg cursor-pointer"
                  >
                    <Shield className="w-3.5 h-3.5 text-[#FBBF24]" />
                    <span>Failover ({failoverConfig.backupServerUrls.length})</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {showFailoverBox && onSaveFailoverConfig && (
            <div className="px-4 py-3 bg-[#13161D] border border-[#222733] rounded-xl text-xs space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[#F3F4F6]">Servidores reserva (failover ordenado)</span>
                <button
                  type="button"
                  onClick={() => setShowFailoverBox(false)}
                  className="text-[#6B7280] hover:text-[#F3F4F6] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <textarea
                rows={2}
                value={failoverUrlsInput}
                onChange={(e) => setFailoverUrlsInput(e.target.value)}
                placeholder="wss://backup.exemplo.duckdns.org/ws/agent (um por linha)"
                className="w-full px-3 py-2 bg-[#0C0E13] border border-[#2D3342] rounded-lg text-[#F3F4F6] font-mono text-xs"
              />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-4 text-[#9CA3AF]">
                  <label className="inline-flex items-center gap-1.5">
                    <span>Trocar após (s):</span>
                    <input
                      type="number"
                      min={5}
                      max={600}
                      value={failoverDelaySec}
                      onChange={(e) => setFailoverDelaySec(Math.max(5, Number(e.target.value) || 30))}
                      className="w-16 px-2 py-1 bg-[#0C0E13] border border-[#2D3342] rounded text-[#F3F4F6] font-mono"
                    />
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <span>Retornar ao primário estável por (s):</span>
                    <input
                      type="number"
                      min={5}
                      max={900}
                      value={failoverDwellSec}
                      onChange={(e) => setFailoverDwellSec(Math.max(5, Number(e.target.value) || 60))}
                      className="w-16 px-2 py-1 bg-[#0C0E13] border border-[#2D3342] rounded text-[#F3F4F6] font-mono"
                    />
                  </label>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    const urls = failoverUrlsInput
                      .split(/\r?\n|,/)
                      .map((s) => s.trim())
                      .filter(Boolean);
                    const err = await onSaveFailoverConfig({
                      backupServerUrls: urls,
                      failoverDelayMs: failoverDelaySec * 1000,
                      primaryDwellMs: failoverDwellSec * 1000,
                    });
                    setFailoverFeedback(err || 'Configuração de failover salva e enviada às estações online.');
                  }}
                  className="px-3 py-1.5 bg-[#10B981]/20 hover:bg-[#10B981]/30 border border-[#10B981]/50 text-[#34D399] font-semibold rounded-lg cursor-pointer"
                >
                  Salvar failover
                </button>
              </div>
              {failoverFeedback && (
                <p className="text-[11px] text-[#34D399]">{failoverFeedback}</p>
              )}
            </div>
          )}

          {alerts.length > 0 && (
            <div className="px-4 py-2.5 bg-[#1D1610] border border-[#78350F] rounded-xl text-xs space-y-1">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[#FCD34D]">
                  Alertas ativos ({alerts.length})
                </span>
                {alertRules && onSaveAlertRules && (
                  <span className="text-[11px] text-[#9CA3AF]">
                    Offline ≥ {alertRules.offlineMinutes}m · Disco ≥ {alertRules.diskPctThreshold}%
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[#FDE68A]">
                {alerts.slice(0, 6).map((a) => (
                  <span key={a.id} className={a.severity === 'critical' ? 'text-[#FCA5A5] font-medium' : ''}>
                    <strong>{a.machineHostname}:</strong> {a.message}
                  </span>
                ))}
                {alerts.length > 6 && <span className="text-[#9CA3AF]">+{alerts.length - 6} mais</span>}
              </div>
            </div>
          )}

          {wolFeedback && (
            <div className="flex items-center justify-between px-4 py-2 bg-[#13161D] border border-[#2D3342] rounded-lg text-xs text-[#D1D5DB]">
              <span>{wolFeedback}</span>
              <button
                type="button"
                onClick={() => setWolFeedback(null)}
                className="text-[#6B7280] hover:text-[#F3F4F6] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

        <div className="bg-[#13161D] border border-[#222733] rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#222733] bg-[#0F1117] text-xs font-semibold text-[#9CA3AF]">
                  <th className="py-3 px-4 w-10">
                    <input
                      type="checkbox"
                      aria-label="Selecionar todas as estações visíveis"
                      checked={
                        onlineFilteredIds.length > 0 &&
                        onlineFilteredIds.every((id) => selectedIds.has(id))
                      }
                      onChange={(e) => {
                        if (e.target.checked) {
                          setSelectedIds(new Set(onlineFilteredIds));
                        } else {
                          setSelectedIds(new Set());
                        }
                      }}
                      className="accent-[#10B981] cursor-pointer"
                    />
                  </th>
                  <th className="py-3 px-4">Estação / Apelido</th>
                  <th className="py-3 px-4">ID Acesso</th>
                  <th className="py-3 px-4">Usuário Windows</th>
                  <th className="py-3 px-4">Setor</th>
                  <th className="py-3 px-4">IP / Sistema</th>
                  <th className="py-3 px-4">Agente</th>
                  <th className="py-3 px-4 text-right">Monitores</th>
                  <th className="py-3 px-4">Permissão</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E232E] text-sm">
                {filtered.map((m) => {
                  const isOnline = m.status !== 'offline';
                  const isEditing = editingId === m.id;
                  return (
                    <tr key={m.id} className="hover:bg-[#191D26] transition-colors">
                      <td className="py-2.5 px-4">
                        <input
                          type="checkbox"
                          disabled={!isOnline}
                          checked={selectedIds.has(m.id)}
                          onChange={() => toggleSelect(m.id)}
                          aria-label={`Selecionar ${m.hostname}`}
                          className="accent-[#10B981] cursor-pointer disabled:opacity-30"
                        />
                      </td>
                      <td className="py-2.5 px-4">
                        {isEditing ? (
                          <input
                            type="text"
                            value={editAlias}
                            onChange={(e) => setEditAlias(e.target.value)}
                            placeholder="Apelido amigável"
                            className="px-2 py-1 text-xs bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] rounded-md w-44"
                          />
                        ) : (
                          <div>
                            <p className="font-semibold text-[#F3F4F6] font-mono text-xs">
                              {m.hostname}
                            </p>
                            {m.alias && <p className="text-xs text-[#9CA3AF]">{m.alias}</p>}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-xs font-mono font-bold text-[#34D399] whitespace-nowrap">
                        <span className="inline-flex items-center gap-1.5">
                          <span>{formatAccessCode(m.accessCode)}</span>
                          {m.accessCode && (
                            <button
                              type="button"
                              onClick={() => handleCopyAccessCode(m.id, m.accessCode)}
                              title="Copiar ID de acesso"
                              className="p-0.5 text-[#9CA3AF] hover:text-[#34D399] cursor-pointer"
                            >
                              {copiedId === m.id ? (
                                <Check className="w-3 h-3 text-[#34D399]" />
                              ) : (
                                <Copy className="w-3 h-3" />
                              )}
                            </button>
                          )}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 text-xs text-[#D1D5DB] font-mono">
                        {m.windowsUser || '—'}
                      </td>
                      <td className="py-2.5 px-4 text-xs text-[#9CA3AF]">
                        {isEditing ? (
                          <select
                            value={editGroup}
                            onChange={(e) => setEditGroup(e.target.value)}
                            className="px-2 py-1 text-xs bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] rounded-md"
                          >
                            {groups.map((g) => (
                              <option key={g.id} value={g.name}>
                                {g.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          m.groupName
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-xs text-[#9CA3AF]">
                        <span className="font-mono">{m.ipAddress}</span> · {m.os}
                        {typeof m.diskUsedPct === 'number' && (
                          <span
                            className={`ml-2 font-mono ${
                              m.diskUsedPct >= 95
                                ? 'text-[#FCA5A5] font-semibold'
                                : m.diskUsedPct >= 85
                                  ? 'text-[#FBBF24] font-semibold'
                                  : 'text-[#6B7280]'
                            }`}
                            title={typeof m.freeDiskGb === 'number' ? `${m.freeDiskGb.toFixed(1)} GB livres` : ''}
                          >
                            · Disco {Math.round(m.diskUsedPct)}%
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-xs whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`font-mono ${
                              latestAgentVersion && compareAgentSemver(m.agentVersion, latestAgentVersion) < 0
                                ? 'text-[#FBBF24]'
                                : 'text-[#D1D5DB]'
                            }`}
                          >
                            v{m.agentVersion}
                          </span>
                          {m.updateStatus && m.updateStatus !== 'idle' && UPDATE_STATUS_LABELS[m.updateStatus] && (
                            <span
                              className={`text-[11px] font-medium ${UPDATE_STATUS_LABELS[m.updateStatus].color}`}
                              title={m.updateMessage || ''}
                            >
                              ({UPDATE_STATUS_LABELS[m.updateStatus].label})
                            </span>
                          )}
                          {m.serverRole === 'backup' && (
                            <span
                              className="text-[11px] font-semibold text-[#FBBF24]"
                              title={`Conectada ao servidor reserva: ${m.connectedServerUrl || ''}`}
                            >
                              Reserva
                            </span>
                          )}
                          {onTriggerAgentUpdate &&
                            latestAgentVersion &&
                            compareAgentSemver(m.agentVersion, latestAgentVersion) < 0 && (
                              <button
                                type="button"
                                onClick={() =>
                                  void onTriggerAgentUpdate({ machineIds: [m.id], forceOutsideWindow: true })
                                }
                                title={`Atualizar para v${latestAgentVersion}`}
                                className="px-1.5 py-0.5 text-[11px] font-semibold text-[#34D399] bg-[#10B981]/15 hover:bg-[#10B981]/25 rounded cursor-pointer"
                              >
                                Atualizar
                              </button>
                            )}
                        </div>
                      </td>
                      <td className="py-2.5 px-4 text-xs text-[#D1D5DB] text-right font-mono tabular-nums">
                        {m.monitors.length || 1}
                      </td>
                      <td className="py-2.5 px-4">
                        <button
                          onClick={() => void onUpdateMachine(m.id, { requireConsent: !m.requireConsent })}
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium border rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                            m.requireConsent
                              ? 'bg-[#2C210C] border-[#D97706] text-[#FCD34D]'
                              : 'bg-[#0F1117] border-[#222733] text-[#9CA3AF] hover:text-[#F3F4F6]'
                          }`}
                          title="Alternar exigência de aceite para esta estação"
                        >
                          <Shield className="w-3 h-3" />
                          <span>{m.requireConsent ? 'Pedir Aceite' : 'Direto'}</span>
                        </button>
                      </td>
                      <td className="py-2.5 px-4">{renderStatusText(m)}</td>
                      <td className="py-2.5 px-4">
                        <div className="flex items-center justify-end gap-2">
                          {isEditing ? (
                            <>
                              <button
                                onClick={() => void saveEdit(m.id)}
                                className="p-1.5 text-[#34D399] hover:bg-[#1E232F] rounded-md cursor-pointer"
                                title="Salvar"
                              >
                                <Check className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => setEditingId(null)}
                                className="p-1.5 text-[#9CA3AF] hover:bg-[#1E232F] rounded-md cursor-pointer"
                                title="Cancelar"
                              >
                                <X className="w-4 h-4" />
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                onClick={() => startEdit(m)}
                                className="p-1.5 text-[#9CA3AF] hover:text-[#F3F4F6] hover:bg-[#1E232F] rounded-md cursor-pointer"
                                title="Editar apelido/setor"
                              >
                                <Edit3 className="w-4 h-4" />
                              </button>
                              {isOnline && (
                                <button
                                  onClick={() => onBatchAction([m.id], m.locked ? 'unlock' : 'lock')}
                                  className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                                    m.locked
                                      ? 'bg-[#10B981] hover:bg-[#34D399] text-[#05130D] font-bold'
                                      : 'bg-[#1B1F29] hover:bg-[#232836] text-[#D1D5DB]'
                                  }`}
                                >
                                  {m.locked ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                                  <span>{m.locked ? 'Desbloquear' : 'Bloquear'}</span>
                                </button>
                              )}
                              {!isOnline && onWakeMachine && (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    const r = await onWakeMachine(m.id);
                                    setWolFeedback(`${m.hostname}: ${r.message}`);
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium bg-[#1B1F29] hover:bg-[#232836] border border-[#2D3342] text-[#34D399] rounded-lg cursor-pointer whitespace-nowrap"
                                  title="Enviar pacote Wake-on-LAN para ligar a estação"
                                >
                                  <span>Ligar</span>
                                </button>
                              )}
                              {!isOnline && (
                                <button
                                  onClick={() => void onDeleteMachine(m.id)}
                                  className="p-1.5 text-[#9CA3AF] hover:text-[#FCA5A5] hover:bg-[#2A1215] rounded-md cursor-pointer"
                                  title="Remover estação offline"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              )}
                              <button
                                onClick={() => onConnectMachine(m, askPermissionOnConnect)}
                                disabled={!isOnline}
                                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] disabled:bg-[#1C2029] disabled:text-[#4B5563] rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                              >
                                <span>Acessar</span>
                                <ArrowUpRight className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        </div>
      )}
    </div>
  );
};
