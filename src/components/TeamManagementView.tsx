import React, { useState } from 'react';
import { ShieldCheck, UserPlus } from 'lucide-react';
import type { AdminUser } from '../../shared/protocol.ts';

interface TeamManagementViewProps {
  admins: AdminUser[];
  currentAdminId: string;
  onCreateAdmin: (payload: { name: string; email: string; password: string }) => Promise<string | null>;
  onToggleAdminStatus: (id: string, active: boolean) => Promise<void>;
  authFetch?: (url: string, options?: RequestInit) => Promise<Response>;
  onRefreshAdmins?: () => Promise<void>;
}

export const TeamManagementView: React.FC<TeamManagementViewProps> = ({
  admins,
  currentAdminId,
  onCreateAdmin,
  onToggleAdminStatus,
  authFetch,
  onRefreshAdmins,
}) => {
  const [totpSetup, setTotpSetup] = useState<{ secret: string; qrDataUrl: string } | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [totpMsg, setTotpMsg] = useState<string | null>(null);
  const [require2faAll, setRequire2faAll] = useState(false);

  React.useEffect(() => {
    if (!authFetch) return;
    authFetch('/api/settings/security')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { require2faAll?: boolean } | null) => {
        if (d && typeof d.require2faAll === 'boolean') setRequire2faAll(d.require2faAll);
      })
      .catch(() => {});
  }, [authFetch]);

  const currentAdmin = admins.find((a) => a.id === currentAdminId);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    const errMsg = await onCreateAdmin({ name, email, password });
    setSaving(false);
    if (errMsg) {
      setError(errMsg);
    } else {
      setName('');
      setEmail('');
      setPassword('');
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <div className="lg:col-span-7 bg-[#13161D] border border-[#222733] rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-[#222733] flex items-center justify-between">
          <div>
            <h3 className="text-sm font-bold text-[#F3F4F6]">Administradores de TI Autorizados</h3>
            <p className="text-xs text-[#9CA3AF] mt-0.5">
              Somente contas listadas aqui possuem acesso remoto às estações do vDesk.
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-[#9CA3AF]">
            {admins.length} contas
          </span>
        </div>

        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-[#222733] bg-[#0F1117] text-xs font-semibold text-[#9CA3AF]">
              <th className="py-2.5 px-4">Nome / E-mail</th>
              <th className="py-2.5 px-4">Último Acesso</th>
              <th className="py-2.5 px-4">Situação</th>
              <th className="py-2.5 px-4 text-right">Ação</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#1E232E] text-xs">
            {admins.map((a) => (
              <tr key={a.id} className="hover:bg-[#191D26] transition-colors">
                <td className="py-3 px-4">
                  <p className="font-semibold text-[#F3F4F6]">{a.name}</p>
                  <p className="text-[#9CA3AF]">{a.email}</p>
                </td>
                <td className="py-3 px-4 font-mono tabular-nums text-[#9CA3AF]">
                  {a.lastLoginAt ? new Date(a.lastLoginAt).toLocaleString('pt-BR') : 'Nunca acessou'}
                </td>
                <td className="py-3 px-4 font-medium">
                  {a.active ? (
                    <span className="text-[#22C55E]">
                      Ativo · Admin TI{a.totpEnabled ? ' · 2FA' : ''}
                    </span>
                  ) : (
                    <span className="text-[#6B7280]">Suspenso</span>
                  )}
                </td>
                <td className="py-3 px-4 text-right whitespace-nowrap">
                  {a.id !== currentAdminId ? (
                    <div className="inline-flex items-center gap-1.5">
                      {authFetch && a.totpEnabled && (
                        <button
                          onClick={async () => {
                            await authFetch(`/api/admins/${a.id}/reset-2fa`, { method: 'POST' });
                            if (onRefreshAdmins) await onRefreshAdmins();
                          }}
                          className="px-2.5 py-1 text-xs font-medium bg-[#2A1215] hover:bg-[#3A171C] border border-[#7F1D1D] text-[#FCA5A5] rounded-md cursor-pointer"
                        >
                          Resetar 2FA
                        </button>
                      )}
                      <button
                        onClick={() => void onToggleAdminStatus(a.id, !a.active)}
                        className="px-3 py-1 text-xs font-medium bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded-md cursor-pointer whitespace-nowrap"
                      >
                        {a.active ? 'Suspender' : 'Reativar'}
                      </button>
                    </div>
                  ) : (
                    <span className="text-[#6B7280]">Sessão atual</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="lg:col-span-5 space-y-5">
        <div className="bg-[#13161D] border border-[#222733] rounded-xl p-6">
          <div className="flex items-center gap-2.5 mb-4">
            <UserPlus className="w-4 h-4 text-[#10B981]" />
            <h3 className="text-sm font-bold text-[#F3F4F6]">Cadastrar Novo Administrador de TI</h3>
          </div>

          <form onSubmit={handleCreate} className="space-y-3.5">
            <div>
              <label className="block text-xs font-semibold text-[#D1D5DB] mb-1">Nome</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Ex.: Mariana Silva"
                className="w-full px-3 py-2 text-sm bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:border-[#10B981]"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-[#D1D5DB] mb-1">E-mail corporativo</label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="mariana.ti@empresa.com.br"
                className="w-full px-3 py-2 text-sm bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:border-[#10B981]"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-[#D1D5DB] mb-1">Senha inicial (mín. 8 caracteres)</label>
              <input
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••••••"
                className="w-full px-3 py-2 text-sm bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:border-[#10B981]"
              />
            </div>

            {error && (
              <div className="px-3 py-2 text-xs text-[#FCA5A5] bg-[#2A1215] border border-[#7F1D1D] rounded-lg">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={saving}
              className="w-full py-2.5 px-4 text-xs font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
            >
              {saving ? 'Cadastrando...' : 'Adicionar Administrador de TI'}
            </button>
          </form>
        </div>

        {authFetch && (
          <div className="bg-[#13161D] border border-[#222733] rounded-xl p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-[#10B981]" />
                <span className="font-bold text-[#F3F4F6]">Autenticação 2FA (TOTP)</span>
              </div>
              <span className={currentAdmin?.totpEnabled ? 'text-[#34D399] font-semibold' : 'text-[#FBBF24]'}>
                {currentAdmin?.totpEnabled ? 'Ativo' : 'Desativado'}
              </span>
            </div>

            <label className="flex items-center gap-2 text-[#9CA3AF] cursor-pointer">
              <input
                type="checkbox"
                checked={require2faAll}
                onChange={async (e) => {
                  const next = e.target.checked;
                  const res = await authFetch('/api/settings/security', {
                    method: 'PUT',
                    body: JSON.stringify({ require2faAll: next }),
                  });
                  if (res.ok) setRequire2faAll(next);
                }}
                className="accent-[#10B981]"
              />
              <span>Exigir 2FA de todos os administradores</span>
            </label>

            {!currentAdmin?.totpEnabled && !totpSetup && (
              <button
                type="button"
                onClick={async () => {
                  setTotpMsg(null);
                  const res = await authFetch('/api/auth/2fa/setup', { method: 'POST' });
                  const data = (await res.json()) as { secret?: string; qrDataUrl?: string; error?: string };
                  if (!res.ok || !data.secret || !data.qrDataUrl) {
                    setTotpMsg(data.error || 'Erro ao iniciar 2FA.');
                    return;
                  }
                  setTotpSetup({ secret: data.secret, qrDataUrl: data.qrDataUrl });
                }}
                className="w-full py-2 px-3 bg-[#10B981]/15 hover:bg-[#10B981]/25 border border-[#10B981]/50 text-[#34D399] font-semibold rounded-lg cursor-pointer"
              >
                Configurar 2FA na minha conta
              </button>
            )}

            {totpSetup && (
              <div className="space-y-2.5 pt-2 border-t border-[#222733]">
                <p className="text-[#9CA3AF]">Escaneie o QR code no app autenticador (Google Authenticator, Authy, Bitwarden):</p>
                <div className="flex justify-center bg-white rounded-lg p-2 w-fit mx-auto">
                  <img src={totpSetup.qrDataUrl} alt="QR Code 2FA TOTP" className="w-40 h-40" />
                </div>
                <p className="text-[11px] font-mono text-[#D1D5DB] break-all text-center">Chave: {totpSetup.secret}</p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value)}
                    placeholder="Código 6 dígitos"
                    className="flex-1 px-2.5 py-1.5 bg-[#0C0E13] border border-[#2D3342] rounded text-[#F3F4F6] font-mono"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      const res = await authFetch('/api/auth/2fa/enable', {
                        method: 'POST',
                        body: JSON.stringify({ code: totpCode }),
                      });
                      const data = (await res.json()) as { recoveryCodes?: string[]; error?: string };
                      if (!res.ok) {
                        setTotpMsg(data.error || 'Código inválido.');
                        return;
                      }
                      setRecoveryCodes(data.recoveryCodes || []);
                      setTotpSetup(null);
                      setTotpCode('');
                      setTotpMsg('2FA ativado! Guarde os códigos de recuperação abaixo em local seguro.');
                      if (onRefreshAdmins) await onRefreshAdmins();
                    }}
                    className="px-3 py-1.5 bg-[#10B981] text-[#05130D] font-bold rounded cursor-pointer"
                  >
                    Ativar
                  </button>
                </div>
              </div>
            )}

            {recoveryCodes && (
              <div className="p-3 bg-[#0C0E13] border border-[#2D3342] rounded-lg space-y-1.5">
                <p className="font-semibold text-[#FBBF24]">Códigos de recuperação (uso único):</p>
                <div className="grid grid-cols-2 gap-1 font-mono text-[11px] text-[#F3F4F6]">
                  {recoveryCodes.map((c) => (
                    <span key={c}>{c}</span>
                  ))}
                </div>
              </div>
            )}

            {currentAdmin?.totpEnabled && (
              <div className="flex gap-2 pt-1">
                <input
                  type="text"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  placeholder="Código 6 dígitos para desativar"
                  className="flex-1 px-2.5 py-1.5 bg-[#0C0E13] border border-[#2D3342] rounded text-[#F3F4F6] font-mono"
                />
                <button
                  type="button"
                  onClick={async () => {
                    const res = await authFetch('/api/auth/2fa/disable', {
                      method: 'POST',
                      body: JSON.stringify({ code: totpCode }),
                    });
                    const data = (await res.json()) as { error?: string };
                    if (!res.ok) {
                      setTotpMsg(data.error || 'Não foi possível desativar.');
                      return;
                    }
                    setTotpCode('');
                    setRecoveryCodes(null);
                    setTotpMsg('2FA desativado.');
                    if (onRefreshAdmins) await onRefreshAdmins();
                  }}
                  className="px-3 py-1.5 bg-[#2A1215] border border-[#7F1D1D] text-[#FCA5A5] font-semibold rounded cursor-pointer"
                >
                  Desativar
                </button>
              </div>
            )}
            {totpMsg && <p className="text-[11px] text-[#34D399]">{totpMsg}</p>}
          </div>
        )}

        <div className="bg-[#13161D] border border-[#222733] rounded-xl p-5 flex items-start gap-3">
          <ShieldCheck className="w-5 h-5 text-[#10B981] shrink-0 mt-0.5" />
          <div className="text-xs text-[#9CA3AF] leading-relaxed">
            <p className="font-semibold text-[#F3F4F6]">Política de Separação de Privilégios</p>
            <p className="mt-1">
              O pacote instalado nas estações dos colaboradores contém exclusivamente o serviço de agente passivo. Não existem credenciais de acesso remoto nem interface de cliente nas máquinas finais.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};
