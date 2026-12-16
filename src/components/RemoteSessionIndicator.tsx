import React, { useEffect, useId, useState } from 'react';
import { VDeskEyePaths, VDeskSvgDefs } from './VDeskLogo.tsx';

interface RemoteSessionIndicatorProps {
  hasVideoFrame: boolean;
  replayKey: number;
  onReplay: () => void;
}

export const RemoteSessionIndicator: React.FC<RemoteSessionIndicatorProps> = ({
  hasVideoFrame,
  replayKey,
  onReplay,
}) => {
  const uid = useId().replace(/:/g, '');
  const [phase, setPhase] = useState<'alert' | 'resting'>('alert');

  useEffect(() => {
    setPhase('alert');
    const timer = window.setTimeout(() => {
      setPhase('resting');
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [replayKey]);

  const showDimmedCenter = !hasVideoFrame || phase === 'alert';
  const showCornerHud = hasVideoFrame && phase === 'resting';

  return (
    <>
      {/* Centered 2.5s remote connection alert (or dark monitor standby) over dimmed backdrop */}
      <div
        aria-hidden={!showDimmedCenter}
        className={`absolute inset-0 z-20 flex items-center justify-center pointer-events-none select-none transition-opacity duration-500 ease-in-out bg-[radial-gradient(circle_at_50%_50%,rgba(5,28,16,0.52)_0%,rgba(2,12,7,0.68)_54%,rgba(2,7,4,0.8)_100%)] backdrop-blur-[2px] ${
          showDimmedCenter ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <div
          aria-hidden="true"
          className="absolute w-[280px] h-[280px] rounded-full bg-[radial-gradient(circle,rgba(16,185,129,0.22)_0%,rgba(16,185,129,0.06)_44%,transparent_72%)] blur-2xl pointer-events-none"
        />
        <svg
          key={`center-${replayKey}-${phase}`}
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 512 512"
          className="relative w-[min(34vw,208px)] h-[min(34vw,208px)] drop-shadow-[0_14px_34px_rgba(0,0,0,0.72)]"
          aria-label="Indicador de acesso remoto ativo"
          role="img"
        >
          <VDeskSvgDefs idPrefix={`${uid}-ctr`} />
          <VDeskEyePaths
            idPrefix={`${uid}-ctr`}
            animateMode={phase === 'alert' ? 'remote-alert' : 'remote-resting'}
          />
        </svg>
      </div>

      {/* Minimalist HUD resting indicator anchored cleanly in monitor corner */}
      <button
        type="button"
        onClick={onReplay}
        aria-label="Reproduzir indicador de conexão remota"
        title="Sessão remota ativa"
        className={`absolute top-4 right-4 z-20 w-11 h-11 rounded-xl flex items-center justify-center bg-[#04150D]/85 border border-[#10B981]/30 shadow-[0_8px_24px_rgba(0,0,0,0.65)] backdrop-blur-md hover:border-[#34D399]/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#10B981] transition-[opacity,transform,border-color] duration-300 ease-out cursor-pointer select-none ${
          showCornerHud
            ? 'opacity-100 scale-100 pointer-events-auto'
            : 'opacity-0 scale-90 pointer-events-none'
        }`}
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 512 512"
          className="w-7 h-7"
          aria-hidden="true"
        >
          <VDeskSvgDefs idPrefix={`${uid}-hud`} />
          <VDeskEyePaths idPrefix={`${uid}-hud`} animateMode="remote-resting" />
        </svg>
      </button>
    </>
  );
};
