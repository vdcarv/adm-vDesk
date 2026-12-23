import React from 'react';
import {
  Monitor,
  LayoutGrid,
  Network,
  Users,
  Download,
  LogOut,
  FileText,
  Zap,
} from 'lucide-react';
import type { AdminUser } from '../../shared/protocol.ts';
import { VDeskHorizontalLogo } from './VDeskLogo.tsx';

export type NavSection = 'inventory' | 'grid' | 'network' | 'playbooks' | 'team' | 'audit' | 'download';

interface SidebarProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  admin: AdminUser;
  onlineCount: number;
  totalCount: number;
  onLogout: () => void;
  onReplaySplash?: () => void;
}

const NAV_ITEMS: Array<{ id: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'grid', label: 'Grade ao Vivo', icon: LayoutGrid },
  { id: 'inventory', label: 'Estações', icon: Monitor },
  { id: 'network', label: 'PCs na Rede', icon: Network },
  { id: 'playbooks', label: 'Playbooks', icon: Zap },
  { id: 'team', label: 'Equipe de TI', icon: Users },
  { id: 'audit', label: 'Auditoria', icon: FileText },
  { id: 'download', label: 'Baixar vDesk', icon: Download },
];

export const Sidebar: React.FC<SidebarProps> = ({
  activeSection,
  onSelectSection,
  admin,
  onlineCount,
  totalCount,
  onLogout,
  onReplaySplash,
}) => {
  return (
    <aside className="w-64 shrink-0 bg-[#0E1015] text-[#D1D5DB] flex flex-col justify-between border-r border-[#222733] min-h-screen select-none">
      <div>
        <div className="px-5 py-5 border-b border-[#222733]">
          <button
            type="button"
            onClick={onReplaySplash}
            aria-label="Reproduzir animação de abertura"
            className="block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#10B981] cursor-pointer"
          >
            <VDeskHorizontalLogo height={30} />
          </button>
          <div className="mt-2.5 flex items-center justify-between text-xs text-[#9CA3AF]">
            <span className="font-medium text-[#D1D5DB]">Console TI</span>
            <span className="font-mono tabular-nums text-[#34D399]">
              {onlineCount}/{totalCount} online
            </span>
          </div>
        </div>

        <nav className="px-3 py-4 space-y-1" aria-label="Navegação Principal">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                onClick={() => onSelectSection(item.id)}
                className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-[#10B981] text-[#05130D] font-bold'
                    : 'font-medium text-[#9CA3AF] hover:bg-[#191D26] hover:text-[#F3F4F6]'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>

      <div className="p-4 border-t border-[#222733] space-y-3">
        <div className="text-xs">
          <p className="font-semibold text-[#F3F4F6] truncate">{admin.name}</p>
          <p className="text-[#9CA3AF] truncate">{admin.email}</p>
          <p className="text-[#6B7280] mt-0.5">Perfil: Administrador de TI</p>
        </div>
        <button
          onClick={onLogout}
          className="w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium text-[#D1D5DB] bg-[#161922] hover:bg-[#1E232F] hover:text-[#F3F4F6] border border-[#272D3A] rounded-lg transition-colors cursor-pointer whitespace-nowrap"
        >
          <LogOut className="w-3.5 h-3.5 shrink-0" />
          <span>Encerrar Sessão</span>
        </button>
      </div>
    </aside>
  );
};
