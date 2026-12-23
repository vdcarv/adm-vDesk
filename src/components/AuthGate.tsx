import React, { useState } from 'react';
import { Lock, ShieldCheck, ArrowRight } from 'lucide-react';
import type { AdminUser } from '../../shared/protocol.ts';
import { VDeskHorizontalLogo, VDeskIconMark } from './VDeskLogo.tsx';

interface AuthGateProps {
  needsSetup: boolean;
  setupRequiresPasscode?: boolean;
  onAuthenticated: (token: string, admin: AdminUser) => void;
  onReplaySplash?: () => void;
}

export const AuthGate: React.FC<AuthGateProps> = ({
  needsSetup,
  setupRequiresPasscode = false,
  onAuthenticated,
  onReplaySplash,
}) => {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [passcode, setPasscode] = useState('');
  const [pending2faToken, setPending2faToken] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      if (pending2faToken) {
        const res = await fetch('/api/auth/2fa/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pendingToken: pending2faToken, code: totpCode }),
        });
        const data = (await res.json()) as { token?: string; admin?: AdminUser; error?: string };
        if (!res.ok || !data.token || !data.admin) {
          setError(data.error || 'Código de verificação inválido.');
          return;
        }
        onAuthenticated(data.token, data.admin);
        return;
      }

      const endpoint = needsSetup ? '/api/auth/setup' : '/api/auth/login';
      const body = needsSetup
        ? { name, email, password, ...(setupRequiresPasscode ? { passcode } : {}) }
        : { email, password };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as {
        token?: string;
        admin?: AdminUser;
        requires2fa?: boolean;
        pendingToken?: string;
        error?: string;
      };
      if (res.ok && data.requires2fa && data.pendingToken) {
        setPending2faToken(data.pendingToken);
        setTotpCode('');
        return;
      }
      if (!res.ok || !data.token || !data.admin) {
        setError(data.error || 'Falha na autenticação.');
        return;
      }
      onAuthenticated(data.token, data.admin);
    } catch {
      setError('Erro de comunicação com o servidor vDesk.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#0B0D11] text-[#F3F4F6] flex flex-col justify-between px-6 py-8">
      <header className="max-w-6xl w-full mx-auto flex items-center justify-between">
        <VDeskHorizontalLogo height={34} />
        <span className="text-xs font-medium text-[#9CA3AF]">Console Exclusivo TI</span>
      </header>

      <main className="max-w-5xl w-full mx-auto grid grid-cols-1 lg:grid-cols-12 gap-10 items-center my-10">
        <div className="lg:col-span-6 space-y-6">
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={onReplaySplash}
              aria-label="Reproduzir animação de abertura"
              className="shrink-0 rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#10B981] cursor-pointer transition-transform duration-150 hover:scale-[1.03]"
            >
              <VDeskIconMark size={60} />
            </button>
            <div>
              <h1 className="text-3xl font-bold tracking-tight text-[#F3F4F6] text-balance">
                vDesk Corporativo
              </h1>
              <p className="text-sm text-[#9CA3AF] mt-0.5">
                Acesso remoto de alta velocidade e gestão centralizada de estações
              </p>
            </div>
          </div>

          <div className="border-t border-[#222733] pt-6 space-y-4 text-sm text-[#D1D5DB] leading-relaxed">
            <div className="flex items-start gap-3">
              <ShieldCheck className="w-5 h-5 text-[#10B981] shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-[#F3F4F6]">Acesso restrito à equipe de TI</p>
                <p className="text-xs text-[#9CA3AF] mt-0.5">
                  Somente contas com perfil Administrador de TI podem visualizar o parque de máquinas e abrir sessões remotas. Estações finais não possuem interface de operador.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <Lock className="w-5 h-5 text-[#34D399] shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-[#F3F4F6]">Conexão direta com controle granular</p>
                <p className="text-xs text-[#9CA3AF] mt-0.5">
                  O agente instalado nas estações opera silenciosamente em segundo plano, com opção de aceite na tela ou acesso imediato de mouse, teclado e múltiplos monitores.
                </p>
              </div>
            </div>
          </div>
        </div>

        <div className="lg:col-span-6">
          <div className="bg-[#13161D] border border-[#222733] rounded-xl p-8">
            <h2 className="text-xl font-bold text-[#F3F4F6]">
              {needsSetup ? 'Configurar Administrador Inicial' : 'Autenticação de Administrador de TI'}
            </h2>
            <p className="text-sm text-[#9CA3AF] mt-1">
              {needsSetup
                ? 'Defina a primeira conta de Administrador de TI para liberar o console vDesk.'
                : 'Entre com suas credenciais corporativas de TI para gerenciar as estações.'}
            </p>

            <form onSubmit={handleSubmit} className="mt-6 space-y-4">
              {pending2faToken ? (
                <>
                  <div>
                    <label htmlFor="admin-totp" className="block text-xs font-semibold text-[#D1D5DB] mb-1.5">
                      Código do autenticador (6 dígitos) ou código de recuperação
                    </label>
                    <input
                      id="admin-totp"
                      type="text"
                      required
                      autoFocus
                      value={totpCode}
                      onChange={(e) => setTotpCode(e.target.value)}
                      placeholder="123456 ou ABCDE-12345"
                      className="w-full px-3.5 py-2.5 text-sm font-mono tracking-widest bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#10B981]/25 focus:border-[#10B981]"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setPending2faToken(null);
                      setTotpCode('');
                      setError(null);
                    }}
                    className="text-xs text-[#9CA3AF] hover:text-[#F3F4F6] cursor-pointer"
                  >
                    Voltar para e-mail e senha
                  </button>
                </>
              ) : (
                <>
                  {needsSetup && (
                    <div>
                      <label htmlFor="admin-name" className="block text-xs font-semibold text-[#D1D5DB] mb-1.5">
                        Nome completo
                      </label>
                      <input
                        id="admin-name"
                        type="text"
                        required
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="Ex.: Carlos Eduardo — TI"
                        className="w-full px-3.5 py-2.5 text-sm bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#10B981]/25 focus:border-[#10B981]"
                      />
                    </div>
                  )}

                  <div>
                    <label htmlFor="admin-email" className="block text-xs font-semibold text-[#D1D5DB] mb-1.5">
                      E-mail corporativo
                    </label>
                    <input
                      id="admin-email"
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="ti@empresa.com.br"
                      className="w-full px-3.5 py-2.5 text-sm bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#10B981]/25 focus:border-[#10B981]"
                    />
                  </div>

                  <div>
                    <label htmlFor="admin-password" className="block text-xs font-semibold text-[#D1D5DB] mb-1.5">
                      Senha {needsSetup ? '(mínimo 8 caracteres)' : ''}
                    </label>
                    <input
                      id="admin-password"
                      type="password"
                      required
                      minLength={needsSetup ? 8 : 1}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••••••"
                      className="w-full px-3.5 py-2.5 text-sm bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#10B981]/25 focus:border-[#10B981]"
                    />
                  </div>

                  {needsSetup && setupRequiresPasscode && (
                    <div>
                      <label htmlFor="admin-passcode" className="block text-xs font-semibold text-[#D1D5DB] mb-1.5">
                        Código de autorização inicial (ADMIN_PASSCODE)
                      </label>
                      <input
                        id="admin-passcode"
                        type="password"
                        required
                        value={passcode}
                        onChange={(e) => setPasscode(e.target.value)}
                        placeholder="Informe o ADMIN_PASSCODE do servidor"
                        className="w-full px-3.5 py-2.5 text-sm bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#10B981]/25 focus:border-[#10B981]"
                      />
                      <p className="text-[11px] text-[#9CA3AF] mt-1">
                        Exigido apenas na criação do primeiro administrador para proteger o servidor público.
                      </p>
                    </div>
                  )}
                </>
              )}

              {error && (
                <div role="alert" className="px-3.5 py-2.5 text-xs font-medium text-[#FCA5A5] bg-[#2A1215] border border-[#7F1D1D] rounded-lg">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-bold text-[#05130D] bg-[#10B981] hover:bg-[#34D399] disabled:opacity-60 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
              >
                <span>
                  {submitting
                    ? 'Validando...'
                    : pending2faToken
                      ? 'Confirmar código 2FA'
                      : needsSetup
                        ? 'Criar Administrador e Entrar'
                        : 'Acessar Painel'}
                </span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          </div>
        </div>
      </main>

      <footer className="max-w-6xl w-full mx-auto text-xs text-[#6B7280] flex items-center justify-between border-t border-[#1D212B] pt-4">
        <span>Tecnologia da Informação</span>
        <span>vDesk — Acesso Remoto Corporativo</span>
      </footer>
    </div>
  );
};
