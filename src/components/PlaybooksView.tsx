import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  SquareTerminal,
  Trash2,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  GroupRecord,
  MachineRecord,
  PlaybookDefinition,
  PlaybookRunRecord,
} from '../../shared/protocol.ts';

interface PlaybooksViewProps {
  machines: MachineRecord[];
  groups: GroupRecord[];
  authFetch: (url: string, options?: RequestInit) => Promise<Response>;
  initialPlaybookId?: string | null;
  initialMachineId?: string | null;
}

const RUN_STATUS_META: Record<
  PlaybookRunRecord['status'],
  { label: string; cls: string }
> = {
  scheduled: { label: 'Agendado', cls: 'bg-[#1E293B] text-[#93C5FD] border-[#334155]' },
  running: { label: 'Executando', cls: 'bg-[#0F291E] text-[#34D399] border-[#10B981]/40' },
  completed: { label: 'Concluído', cls: 'bg-[#0F291E] text-[#34D399] border-[#10B981]/40' },
  partial: { label: 'Parcial', cls: 'bg-[#2B200B] text-[#FBBF24] border-[#92400E]' },
  failed: { label: 'Falhou', cls: 'bg-[#2A1215] text-[#FCA5A5] border-[#7F1D1D]' },
  cancelled: { label: 'Cancelado', cls: 'bg-[#1C2029] text-[#9CA3AF] border-[#374151]' },
};

export const PlaybooksView: React.FC<PlaybooksViewProps> = ({
  machines,
  groups,
  authFetch,
  initialPlaybookId,
  initialMachineId,
}) => {
  const [playbooks, setPlaybooks] = useState<PlaybookDefinition[]>([]);
  const [runs, setRuns] = useState<PlaybookRunRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [selectedPlaybookId, setSelectedPlaybookId] = useState<string>('');
  const [targetMode, setTargetMode] = useState<'machines' | 'group'>('machines');
  const [selectedMachineIds, setSelectedMachineIds] = useState<string[]>([]);
  const [selectedGroupName, setSelectedGroupName] = useState<string>('');
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [scheduledFor, setScheduledFor] = useState<string>('');

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);

  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newScript, setNewScript] = useState('');
  const [newTimeout, setNewTimeout] = useState('60');
  const [newElevated, setNewElevated] = useState(true);
  const [newDisruptive, setNewDisruptive] = useState(false);
  const [newDestructive, setNewDestructive] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      const [pbRes, rRes] = await Promise.all([
        authFetch('/api/playbooks'),
        authFetch('/api/playbooks/runs'),
      ]);
      if (pbRes.ok) {
        const data = (await pbRes.json()) as { playbooks: PlaybookDefinition[] };
        setPlaybooks(data.playbooks);
        setSelectedPlaybookId((prev) => prev || initialPlaybookId || data.playbooks[0]?.id || '');
      }
      if (rRes.ok) {
        const data = (await rRes.json()) as { runs: PlaybookRunRecord[] };
        setRuns(data.runs);
      }
    } catch {
      setError('Falha ao carregar playbooks.');
    } finally {
      setLoading(false);
    }
  }, [authFetch, initialPlaybookId]);

  useEffect(() => {
    void loadAll();
    const timer = setInterval(() => {
      void authFetch('/api/playbooks/runs')
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { runs: PlaybookRunRecord[] } | null) => {
          if (d?.runs) setRuns(d.runs);
        })
        .catch(() => {});
    }, 4000);
    return () => clearInterval(timer);
  }, [loadAll, authFetch]);

  useEffect(() => {
    if (initialPlaybookId) setSelectedPlaybookId(initialPlaybookId);
  }, [initialPlaybookId]);

  useEffect(() => {
    if (initialMachineId) {
      setTargetMode('machines');
      setSelectedMachineIds([initialMachineId]);
    }
  }, [initialMachineId]);

  useEffect(() => {
    if (!selectedGroupName && groups.length > 0) {
      setSelectedGroupName(groups[0].name);
    }
  }, [groups, selectedGroupName]);

  const selectedPlaybook = playbooks.find((p) => p.id === selectedPlaybookId) || null;

  useEffect(() => {
    if (!selectedPlaybook) return;
    const defaults: Record<string, string> = {};
    for (const def of selectedPlaybook.params) {
      defaults[def.key] = def.defaultValue || '';
    }
    setParamValues(defaults);
  }, [selectedPlaybook]);

  const targetMachines =
    targetMode === 'group'
      ? machines.filter((m) => m.groupName === selectedGroupName)
      : machines.filter((m) => selectedMachineIds.includes(m.id));

  const toggleMachine = (id: string) => {
    setSelectedMachineIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleRequestRun = () => {
    setError(null);
    setNotice(null);
    if (!selectedPlaybook) return;
    if (targetMachines.length === 0) {
      setError('Selecione ao menos uma estação ou grupo com máquinas.');
      return;
    }
    for (const def of selectedPlaybook.params) {
      if (def.required && !String(paramValues[def.key] || '').trim()) {
        setError(`Preencha o parâmetro obrigatório: ${def.label}.`);
        return;
      }
    }
    if (selectedPlaybook.destructive || targetMachines.length > 1 || !selectedPlaybook.builtin) {
      setConfirmOpen(true);
    } else {
      void executeRun();
    }
  };

  const executeRun = async () => {
    if (!selectedPlaybook) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await authFetch('/api/playbooks/run', {
        method: 'POST',
        body: JSON.stringify({
          playbookId: selectedPlaybook.id,
          machineIds: targetMode === 'machines' ? selectedMachineIds : undefined,
          groupName: targetMode === 'group' ? selectedGroupName : undefined,
          params: paramValues,
          scheduledFor: scheduledFor ? new Date(scheduledFor).toISOString() : null,
        }),
      });
      const data = (await res.json()) as { run?: PlaybookRunRecord; error?: string };
      if (!res.ok || !data.run) {
        setError(data.error || 'Falha ao disparar playbook.');
        return;
      }
      setConfirmOpen(false);
      setScheduledFor('');
      setRuns((prev) => [data.run!, ...prev]);
      setExpandedRunId(data.run.id);
      setNotice(
        data.run.status === 'scheduled'
          ? `Playbook agendado para ${targetMachines.length} estação(ões).`
          : `Playbook disparado em ${targetMachines.length} estação(ões).`
      );
    } catch {
      setError('Erro de comunicação ao disparar playbook.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelRun = async (runId: string) => {
    try {
      const res = await authFetch(`/api/playbooks/runs/${runId}/cancel`, { method: 'POST' });
      const data = (await res.json()) as { run?: PlaybookRunRecord; error?: string };
      if (!res.ok) {
        setError(data.error || 'Não foi possível cancelar.');
        return;
      }
      if (data.run) {
        setRuns((prev) => prev.map((r) => (r.id === runId ? data.run! : r)));
      }
    } catch {
      setError('Erro ao cancelar execução.');
    }
  };

  const handleCreatePlaybook = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await authFetch('/api/playbooks', {
        method: 'POST',
        body: JSON.stringify({
          name: newName,
          description: newDesc,
          script: newScript,
          timeoutSec: Number(newTimeout) || 60,
          requiresElevation: newElevated,
          disruptive: newDisruptive,
          destructive: newDestructive,
        }),
      });
      const data = (await res.json()) as { playbook?: PlaybookDefinition; error?: string };
      if (!res.ok || !data.playbook) {
        setError(data.error || 'Erro ao criar playbook customizado.');
        return;
      }
      setPlaybooks((prev) => [...prev, data.playbook!]);
      setSelectedPlaybookId(data.playbook.id);
      setNewName('');
      setNewDesc('');
      setNewScript('');
      setShowCreateForm(false);
      setNotice(`Playbook "${data.playbook.name}" criado.`);
    } catch {
      setError('Erro de comunicação ao criar playbook.');
    }
  };

  const handleDeletePlaybook = async (id: string) => {
    setError(null);
    const res = await authFetch(`/api/playbooks/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      setError(d.error || 'Falha ao excluir playbook.');
      return;
    }
    setPlaybooks((prev) => prev.filter((p) => p.id !== id));
    if (selectedPlaybookId === id) {
      setSelectedPlaybookId(playbooks.find((p) => p.id !== id)?.id || '');
    }
  };

  const formatDate = (iso: string | null) => {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleString('pt-BR');
    } catch {
      return iso;
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="text-xs text-[#9CA3AF]">
          Execute ações corretivas padronizadas com um clique em uma estação ou em lote por setor.
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowCreateForm((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-[#161922] hover:bg-[#1E232F] border border-[#272D3A] text-[#F3F4F6] cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Novo Playbook</span>
          </button>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg bg-[#161922] hover:bg-[#1E232F] border border-[#272D3A] text-[#D1D5DB] cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Atualizar</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="px-4 py-3 text-xs text-[#FCA5A5] bg-[#2A1215] border border-[#7F1D1D] rounded-lg">
          {error}
        </div>
      )}
      {notice && (
        <div className="px-4 py-3 text-xs text-[#34D399] bg-[#0F291E] border border-[#10B981]/40 rounded-lg">
          {notice}
        </div>
      )}

      {showCreateForm && (
        <form
          onSubmit={handleCreatePlaybook}
          className="bg-[#0F1117] border border-[#222733] rounded-xl p-5 space-y-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-[#F3F4F6]">Criar Playbook Customizado (PowerShell)</h2>
            <button
              type="button"
              onClick={() => setShowCreateForm(false)}
              className="text-[#9CA3AF] hover:text-[#F3F4F6] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <label className="block md:col-span-2 text-xs text-[#9CA3AF]">
              Nome
              <input
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Ex.: Limpar cache do Teams"
                className="mt-1 w-full px-3 py-2 text-xs bg-[#14171F] border border-[#272D3A] rounded-lg text-[#F3F4F6] focus:outline-none focus:border-[#10B981]"
              />
            </label>
            <label className="block text-xs text-[#9CA3AF]">
              Timeout (seg)
              <input
                type="number"
                min={10}
                max={600}
                value={newTimeout}
                onChange={(e) => setNewTimeout(e.target.value)}
                className="mt-1 w-full px-3 py-2 text-xs bg-[#14171F] border border-[#272D3A] rounded-lg text-[#F3F4F6] focus:outline-none focus:border-[#10B981]"
              />
            </label>
          </div>
          <label className="block text-xs text-[#9CA3AF]">
            Descrição
            <input
              type="text"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              placeholder="Resumo curto do impacto e objetivo"
              className="mt-1 w-full px-3 py-2 text-xs bg-[#14171F] border border-[#272D3A] rounded-lg text-[#F3F4F6] focus:outline-none focus:border-[#10B981]"
            />
          </label>
          <label className="block text-xs text-[#9CA3AF]">
            Script PowerShell
            <textarea
              required
              rows={4}
              value={newScript}
              onChange={(e) => setNewScript(e.target.value)}
              placeholder='Write-Output "Executando correção..."'
              className="mt-1 w-full px-3 py-2 text-xs font-mono bg-[#14171F] border border-[#272D3A] rounded-lg text-[#F3F4F6] focus:outline-none focus:border-[#10B981]"
            />
          </label>
          <div className="flex flex-wrap items-center gap-5 text-xs text-[#D1D5DB]">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={newElevated} onChange={(e) => setNewElevated(e.target.checked)} />
              <span>Requer privilégio elevado</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={newDisruptive} onChange={(e) => setNewDisruptive(e.target.checked)} />
              <span>Interrompe serviço/rede</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={newDestructive} onChange={(e) => setNewDestructive(e.target.checked)} />
              <span>Destrutivo (exige confirmação)</span>
            </label>
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              className="px-4 py-2 text-xs font-bold bg-[#10B981] hover:bg-[#059669] text-[#05130D] rounded-lg cursor-pointer"
            >
              Salvar Playbook
            </button>
          </div>
        </form>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        {/* Catalog */}
        <div className="xl:col-span-7 space-y-3">
          <h2 className="text-sm font-semibold text-[#F3F4F6]">Catálogo ({playbooks.length})</h2>
          {loading ? (
            <div className="text-xs text-[#9CA3AF] py-6">Carregando playbooks...</div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {playbooks.map((pb) => {
                const active = pb.id === selectedPlaybookId;
                return (
                  <div
                    key={pb.id}
                    onClick={() => setSelectedPlaybookId(pb.id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') setSelectedPlaybookId(pb.id);
                    }}
                    className={`p-4 rounded-xl border transition-colors cursor-pointer text-left ${
                      active
                        ? 'bg-[#0F241B] border-[#10B981]'
                        : 'bg-[#0F1117] border-[#222733] hover:border-[#343B4D]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Zap className={`w-4 h-4 shrink-0 ${active ? 'text-[#34D399]' : 'text-[#9CA3AF]'}`} />
                        <p className="text-xs font-semibold text-[#F3F4F6] truncate">{pb.name}</p>
                      </div>
                      {!pb.builtin && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeletePlaybook(pb.id);
                          }}
                          title="Excluir playbook customizado"
                          className="text-[#6B7280] hover:text-[#FCA5A5] cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                    <p className="mt-1.5 text-[11px] text-[#9CA3AF] line-clamp-2">{pb.description || 'Script customizado'}</p>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {!pb.builtin && (
                        <span className="px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide rounded border bg-[#161922] text-[#D1D5DB] border-[#374151]">
                          Customizado
                        </span>
                      )}
                      {pb.requiresElevation && (
                        <span className="px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide rounded border bg-[#1E293B] text-[#93C5FD] border-[#334155]">
                          Elevado
                        </span>
                      )}
                      {pb.disruptive && (
                        <span className="px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide rounded border bg-[#2B200B] text-[#FBBF24] border-[#92400E]">
                          Interrompe
                        </span>
                      )}
                      {pb.destructive && (
                        <span className="px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide rounded border bg-[#2A1215] text-[#FCA5A5] border-[#7F1D1D]">
                          Destrutivo
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Execution Panel */}
        <div className="xl:col-span-5">
          <div className="bg-[#0F1117] border border-[#222733] rounded-xl p-5 space-y-4 sticky top-6">
            <div className="flex items-center gap-2">
              <SquareTerminal className="w-4 h-4 text-[#34D399]" />
              <h2 className="text-sm font-semibold text-[#F3F4F6]">Executar Playbook</h2>
            </div>

            {!selectedPlaybook ? (
              <p className="text-xs text-[#9CA3AF]">Selecione um playbook no catálogo ao lado.</p>
            ) : (
              <>
                <div>
                  <p className="text-xs font-semibold text-[#F3F4F6]">{selectedPlaybook.name}</p>
                  <p className="text-[11px] text-[#9CA3AF] mt-0.5">{selectedPlaybook.description}</p>
                </div>

                {selectedPlaybook.params.length > 0 && (
                  <div className="space-y-2.5 pt-2 border-t border-[#222733]">
                    {selectedPlaybook.params.map((def) => (
                      <label key={def.key} className="block text-xs text-[#9CA3AF]">
                        {def.label}
                        {def.required && <span className="text-[#FCA5A5]"> *</span>}
                        <input
                          type={def.type === 'number' ? 'number' : 'text'}
                          value={paramValues[def.key] || ''}
                          placeholder={def.placeholder || ''}
                          onChange={(e) =>
                            setParamValues((prev) => ({ ...prev, [def.key]: e.target.value }))
                          }
                          className="mt-1 w-full px-3 py-2 text-xs bg-[#14171F] border border-[#272D3A] rounded-lg text-[#F3F4F6] focus:outline-none focus:border-[#10B981]"
                        />
                      </label>
                    ))}
                  </div>
                )}

                {!selectedPlaybook.builtin && (
                  <div className="space-y-1">
                    <p className="text-[11px] font-medium text-[#9CA3AF]">Prévia do PowerShell</p>
                    <pre className="p-2.5 text-[11px] font-mono bg-[#0B0D11] border border-[#272D3A] rounded-lg text-[#D1D5DB] overflow-x-auto max-h-32">
                      {selectedPlaybook.script}
                    </pre>
                  </div>
                )}

                <div className="space-y-2.5 pt-2 border-t border-[#222733]">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setTargetMode('machines')}
                      className={`flex-1 py-1.5 text-xs font-medium rounded-lg border cursor-pointer ${
                        targetMode === 'machines'
                          ? 'bg-[#10B981] text-[#05130D] border-[#10B981] font-bold'
                          : 'bg-[#14171F] text-[#9CA3AF] border-[#272D3A]'
                      }`}
                    >
                      Estações ({selectedMachineIds.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setTargetMode('group')}
                      className={`flex-1 py-1.5 text-xs font-medium rounded-lg border cursor-pointer ${
                        targetMode === 'group'
                          ? 'bg-[#10B981] text-[#05130D] border-[#10B981] font-bold'
                          : 'bg-[#14171F] text-[#9CA3AF] border-[#272D3A]'
                      }`}
                    >
                      Por Grupo
                    </button>
                  </div>

                  {targetMode === 'group' ? (
                    <select
                      value={selectedGroupName}
                      onChange={(e) => setSelectedGroupName(e.target.value)}
                      className="w-full px-3 py-2 text-xs bg-[#14171F] border border-[#272D3A] rounded-lg text-[#F3F4F6] focus:outline-none focus:border-[#10B981]"
                    >
                      {groups.map((g) => {
                        const cnt = machines.filter((m) => m.groupName === g.name).length;
                        return (
                          <option key={g.id} value={g.name}>
                            {g.name} ({cnt} estações)
                          </option>
                        );
                      })}
                    </select>
                  ) : (
                    <div className="max-h-44 overflow-y-auto space-y-1 pr-1">
                      {machines.length === 0 ? (
                        <p className="text-[11px] text-[#6B7280] py-2">Nenhuma estação cadastrada.</p>
                      ) : (
                        machines.map((m) => (
                          <label
                            key={m.id}
                            className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[#14171F] border border-[#222733] text-xs cursor-pointer hover:border-[#343B4D]"
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <input
                                type="checkbox"
                                checked={selectedMachineIds.includes(m.id)}
                                onChange={() => toggleMachine(m.id)}
                              />
                              <span className="text-[#F3F4F6] truncate">{m.alias || m.hostname}</span>
                            </span>
                            <span
                              className={`text-[10px] font-mono ${
                                m.status === 'offline' ? 'text-[#6B7280]' : 'text-[#34D399]'
                              }`}
                            >
                              {m.status === 'offline' ? 'offline' : 'online'}
                            </span>
                          </label>
                        ))
                      )}
                    </div>
                  )}
                </div>

                <label className="block text-xs text-[#9CA3AF] pt-2 border-t border-[#222733]">
                  <span className="inline-flex items-center gap-1.5">
                    <CalendarClock className="w-3.5 h-3.5" />
                    Agendar (opcional)
                  </span>
                  <input
                    type="datetime-local"
                    value={scheduledFor}
                    onChange={(e) => setScheduledFor(e.target.value)}
                    className="mt-1 w-full px-3 py-2 text-xs bg-[#14171F] border border-[#272D3A] rounded-lg text-[#F3F4F6] focus:outline-none focus:border-[#10B981]"
                  />
                </label>

                <button
                  type="button"
                  disabled={submitting || targetMachines.length === 0}
                  onClick={handleRequestRun}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-bold bg-[#10B981] hover:bg-[#059669] disabled:opacity-40 text-[#05130D] rounded-lg cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>
                    {scheduledFor ? 'Agendar' : 'Executar'} em {targetMachines.length} estação(ões)
                  </span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* History Table */}
      <div className="bg-[#0F1117] border border-[#222733] rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-[#222733] flex items-center justify-between">
          <h2 className="text-sm font-semibold text-[#F3F4F6]">Histórico de Execuções</h2>
          <span className="text-[11px] font-mono text-[#9CA3AF]">{runs.length} registros</span>
        </div>
        {runs.length === 0 ? (
          <div className="p-6 text-xs text-[#9CA3AF]">Nenhum playbook executado ainda.</div>
        ) : (
          <div className="divide-y divide-[#222733]">
            {runs.map((run) => {
              const meta = RUN_STATUS_META[run.status];
              const expanded = expandedRunId === run.id;
              const okCount = run.results.filter((r) => r.status === 'ok').length;
              const canCancel = run.status === 'scheduled' || run.status === 'running';
              return (
                <div key={run.id} className="bg-[#0F1117]">
                  <div
                    className="px-5 py-3 flex flex-wrap items-center justify-between gap-3 hover:bg-[#14171F] cursor-pointer"
                    onClick={() => setExpandedRunId(expanded ? null : run.id)}
                  >
                    <div className="min-w-0 flex items-center gap-3">
                      {expanded ? (
                        <ChevronUp className="w-4 h-4 text-[#6B7280] shrink-0" />
                      ) : (
                        <ChevronDown className="w-4 h-4 text-[#6B7280] shrink-0" />
                      )}
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-[#F3F4F6] truncate">{run.playbookName}</p>
                        <p className="text-[11px] text-[#9CA3AF]">
                          {run.adminName} · {formatDate(run.scheduledFor || run.createdAt)}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-[11px] font-mono tabular-nums text-[#9CA3AF]">
                        {okCount}/{run.results.length} ok
                      </span>
                      <span className={`px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide rounded border ${meta.cls}`}>
                        {meta.label}
                      </span>
                      {canCancel && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleCancelRun(run.id);
                          }}
                          className="px-2 py-1 text-[11px] font-medium rounded border border-[#7F1D1D] bg-[#2A1215] text-[#FCA5A5] hover:bg-[#3A171B] cursor-pointer"
                        >
                          Cancelar
                        </button>
                      )}
                    </div>
                  </div>
                  {expanded && (
                    <div className="px-5 pb-4 pt-1 bg-[#0B0D11] border-t border-[#1C2029] space-y-2">
                      {run.results.map((r) => (
                        <div
                          key={r.machineId}
                          className="flex flex-col md:flex-row md:items-start justify-between gap-2 p-2.5 rounded-lg bg-[#14171F] border border-[#222733] text-xs"
                        >
                          <div className="flex items-center gap-2 shrink-0">
                            {r.status === 'ok' ? (
                              <CheckCircle2 className="w-3.5 h-3.5 text-[#34D399]" />
                            ) : r.status === 'error' || r.status === 'timeout' || r.status === 'offline' ? (
                              <XCircle className="w-3.5 h-3.5 text-[#FCA5A5]" />
                            ) : (
                              <AlertTriangle className="w-3.5 h-3.5 text-[#FBBF24]" />
                            )}
                            <span className="font-semibold text-[#F3F4F6]">{r.machineHostname}</span>
                            <span className="text-[10px] font-mono uppercase text-[#9CA3AF]">{r.status}</span>
                          </div>
                          <p className="text-[11px] font-mono text-[#D1D5DB] whitespace-pre-wrap break-words md:text-right max-w-2xl">
                            {r.outputSummary || 'Aguardando retorno...'}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Confirmation Modal */}
      {confirmOpen && selectedPlaybook && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="bg-[#0F1117] border border-[#272D3A] rounded-xl max-w-lg w-full p-6 space-y-4">
            <div className="flex items-start gap-3">
              <ShieldAlert className="w-5 h-5 text-[#FBBF24] shrink-0 mt-0.5" />
              <div>
                <h3 className="text-sm font-bold text-[#F3F4F6]">Confirmar execução de playbook</h3>
                <p className="text-xs text-[#9CA3AF] mt-1">
                  Você está prestes a {scheduledFor ? 'agendar' : 'executar'}{' '}
                  <strong className="text-[#F3F4F6]">{selectedPlaybook.name}</strong> em{' '}
                  <strong className="text-[#34D399]">{targetMachines.length} estação(ões)</strong>.
                </p>
              </div>
            </div>
            {!selectedPlaybook.builtin && (
              <div>
                <p className="text-[11px] font-medium text-[#9CA3AF] mb-1">
                  Script PowerShell completo que será executado:
                </p>
                <pre className="p-3 text-[11px] font-mono bg-[#0B0D11] border border-[#272D3A] rounded-lg text-[#D1D5DB] overflow-x-auto max-h-48">
                  {selectedPlaybook.script}
                </pre>
              </div>
            )}
            <div className="text-[11px] text-[#9CA3AF]">
              Estações afetadas: {targetMachines.map((m) => m.alias || m.hostname).slice(0, 12).join(', ')}
              {targetMachines.length > 12 ? ` e mais ${targetMachines.length - 12}...` : ''}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmOpen(false)}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-[#272D3A] bg-[#161922] text-[#D1D5DB] cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void executeRun()}
                className="px-4 py-2 text-xs font-bold rounded-lg bg-[#10B981] hover:bg-[#059669] disabled:opacity-50 text-[#05130D] cursor-pointer"
              >
                {submitting ? 'Enviando...' : 'Confirmar e Executar'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
