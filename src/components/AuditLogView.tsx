import React, { useCallback, useEffect, useState } from 'react';
import { Download, RefreshCw, Search, Shield } from 'lucide-react';
import type { AuditLogRecord } from '../../shared/protocol.ts';

interface AuditLogViewProps {
  authFetch: (url: string, options?: RequestInit) => Promise<Response>;
  token: string;
}

export const AuditLogView: React.FC<AuditLogViewProps> = ({ authFetch, token }) => {
  const [logs, setLogs] = useState<AuditLogRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [adminId, setAdminId] = useState('');
  const [machineId, setMachineId] = useState('');
  const [action, setAction] = useState('');
  const [retentionDays, setRetentionDays] = useState(90);
  const [savingRetention, setSavingRetention] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const buildQueryString = useCallback(() => {
    const params = new URLSearchParams();
    if (from) params.set('from', `${from}T00:00:00.000Z`);
    if (to) params.set('to', `${to}T23:59:59.999Z`);
    if (adminId.trim()) params.set('adminId', adminId.trim());
    if (machineId.trim()) params.set('machineId', machineId.trim());
    if (action.trim()) params.set('action', action.trim());
    const qs = params.toString();
    return qs ? `?${qs}` : '';
  }, [from, to, adminId, machineId, action]);

  const loadLogs = useCallback(async () => {
    setLoading(true);
    try {
      const [logRes, secRes] = await Promise.all([
        authFetch(`/api/audit-logs${buildQueryString()}`),
        authFetch('/api/settings/security'),
      ]);
      if (logRes.ok) {
        const data = (await logRes.json()) as { logs: AuditLogRecord[] };
        setLogs(data.logs || []);
      }
      if (secRes.ok) {
        const sec = (await secRes.json()) as { auditRetentionDays?: number };
        if (typeof sec.auditRetentionDays === 'number') setRetentionDays(sec.auditRetentionDays);
      }
    } finally {
      setLoading(false);
    }
  }, [authFetch, buildQueryString]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  const handleExportCsv = async () => {
    const res = await fetch(`/api/audit-logs/export${buildQueryString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'vdesk-auditoria.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleSaveRetention = async () => {
    setSavingRetention(true);
    setFeedback(null);
    try {
      const res = await authFetch('/api/settings/security', {
        method: 'PUT',
        body: JSON.stringify({ auditRetentionDays: retentionDays }),
      });
      if (res.ok) {
        setFeedback(`Retenção atualizada para ${retentionDays} dias.`);
      } else {
        setFeedback('Não foi possível salvar a retenção.');
      }
    } finally {
      setSavingRetention(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-[#13161D] border border-[#222733] rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm font-bold text-[#F3F4F6]">
            <Shield className="w-4 h-4 text-[#10B981]" />
            <span>Trilha de Auditoria</span>
            <span className="text-xs font-mono font-normal text-[#9CA3AF]">({logs.length} registros)</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label className="inline-flex items-center gap-1.5 text-[#9CA3AF]">
              <span>Retenção (dias):</span>
              <input
                type="number"
                min={7}
                max={3650}
                value={retentionDays}
                onChange={(e) => setRetentionDays(Math.max(7, Number(e.target.value) || 90))}
                className="w-16 px-2 py-1 bg-[#0C0E13] border border-[#2D3342] rounded text-[#F3F4F6] font-mono"
              />
            </label>
            <button
              type="button"
              onClick={() => void handleSaveRetention()}
              disabled={savingRetention}
              className="px-2.5 py-1.5 bg-[#1B1F29] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded-lg cursor-pointer"
            >
              Salvar retenção
            </button>
            <button
              type="button"
              onClick={() => void loadLogs()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#1B1F29] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded-lg cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Atualizar</span>
            </button>
            <button
              type="button"
              onClick={() => void handleExportCsv()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#10B981]/15 hover:bg-[#10B981]/25 border border-[#10B981]/50 text-[#34D399] font-semibold rounded-lg cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Exportar CSV</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-5 gap-2.5 text-xs">
          <input
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            aria-label="Data inicial"
            className="px-2.5 py-1.5 bg-[#0C0E13] border border-[#2D3342] rounded-lg text-[#F3F4F6]"
          />
          <input
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            aria-label="Data final"
            className="px-2.5 py-1.5 bg-[#0C0E13] border border-[#2D3342] rounded-lg text-[#F3F4F6]"
          />
          <input
            type="text"
            value={adminId}
            onChange={(e) => setAdminId(e.target.value)}
            placeholder="E-mail ou ID do admin"
            className="px-2.5 py-1.5 bg-[#0C0E13] border border-[#2D3342] rounded-lg text-[#F3F4F6] placeholder:text-[#6B7280]"
          />
          <input
            type="text"
            value={machineId}
            onChange={(e) => setMachineId(e.target.value)}
            placeholder="Estação (ex.: L069)"
            className="px-2.5 py-1.5 bg-[#0C0E13] border border-[#2D3342] rounded-lg text-[#F3F4F6] placeholder:text-[#6B7280]"
          />
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[#6B7280] absolute left-2.5 top-2" />
            <input
              type="text"
              value={action}
              onChange={(e) => setAction(e.target.value)}
              placeholder="Ação (ex.: session_)"
              className="w-full pl-8 pr-2.5 py-1.5 bg-[#0C0E13] border border-[#2D3342] rounded-lg text-[#F3F4F6] placeholder:text-[#6B7280]"
            />
          </div>
        </div>
        {feedback && <p className="text-[11px] text-[#34D399]">{feedback}</p>}
      </div>

      <div className="bg-[#13161D] border border-[#222733] rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#222733] bg-[#0F1117] font-semibold text-[#9CA3AF]">
                <th className="py-2.5 px-3 whitespace-nowrap">Data/Hora</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Ação</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Administrador</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Estação</th>
                <th className="py-2.5 px-3 whitespace-nowrap">IP</th>
                <th className="py-2.5 px-3">Detalhes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E232E]">
              {logs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-[#6B7280]">
                    Nenhum evento encontrado com os filtros atuais.
                  </td>
                </tr>
              ) : (
                logs.map((l) => (
                  <tr key={l.id} className="hover:bg-[#191D26]">
                    <td className="py-2 px-3 font-mono text-[#9CA3AF] whitespace-nowrap">
                      {new Date(l.createdAt).toLocaleString('pt-BR')}
                    </td>
                    <td className="py-2 px-3 font-mono text-[#34D399] whitespace-nowrap">{l.action}</td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <span className="text-[#F3F4F6] font-medium">{l.adminName}</span>{' '}
                      <span className="text-[#6B7280]">{l.adminEmail}</span>
                    </td>
                    <td className="py-2 px-3 font-mono text-[#D1D5DB] whitespace-nowrap">
                      {l.machineHostname || l.machineId || '—'}
                    </td>
                    <td className="py-2 px-3 font-mono text-[#9CA3AF] whitespace-nowrap">{l.ipAddress || '—'}</td>
                    <td className="py-2 px-3 text-[#D1D5DB] max-w-md truncate" title={l.details}>
                      {l.details || '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
