import React, { useEffect, useId, useState } from 'react';
import { VDeskEyePaths, VDeskSvgDefs } from './VDeskLogo.tsx';

interface SplashScreenProps {
  mode: 'entrance' | 'loop';
  readyToExit: boolean;
  onComplete: () => void;
}

export const SplashScreen: React.FC<SplashScreenProps> = ({
  mode,
  readyToExit,
  onComplete,
}) => {
  const uid = useId().replace(/:/g, '');
  const [minDurationElapsed, setMinDurationElapsed] = useState(false);
  const [fadingOut, setFadingOut] = useState(false);

  useEffect(() => {
    if (mode !== 'entrance') return;
    const timer = window.setTimeout(() => {
      setMinDurationElapsed(true);
    }, 2600);
    return () => window.clearTimeout(timer);
  }, [mode]);

  useEffect(() => {
    if (mode !== 'entrance' || !minDurationElapsed || !readyToExit) return;
    setFadingOut(true);
    const doneTimer = window.setTimeout(() => {
      onComplete();
    }, 360);
    return () => window.clearTimeout(doneTimer);
  }, [mode, minDurationElapsed, readyToExit, onComplete]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') {
        if (!readyToExit && mode === 'entrance') return;
        setFadingOut(true);
        window.setTimeout(onComplete, 220);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mode, readyToExit, onComplete]);

  const handleDismiss = () => {
    if (!readyToExit && mode === 'entrance') return;
    setFadingOut(true);
    window.setTimeout(onComplete, 220);
  };

  return (
    <div
      role="presentation"
      onClick={handleDismiss}
      className={`fixed inset-0 z-50 flex items-center justify-center overflow-hidden select-none bg-[radial-gradient(circle_at_50%_50%,#072414_0%,#03140B_46%,#020805_100%)] transition-opacity duration-[350ms] ease-in-out ${
        fadingOut ? 'opacity-0 pointer-events-none' : 'opacity-100'
      }`}
    >
      {/* Soft breathing obsidian-emerald ambient halo behind the eye */}
      <div
        aria-hidden="true"
        className="vdesk-splash-ambient absolute w-[360px] h-[360px] rounded-full bg-[radial-gradient(circle,#10B981_0%,rgba(16,185,129,0.14)_36%,transparent_72%)] opacity-25 blur-2xl pointer-events-none"
      />

      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 512 512"
        className="relative w-[min(62vw,300px)] h-[min(62vw,300px)] drop-shadow-[0_18px_42px_rgba(0,0,0,0.75)]"
        aria-label="vDesk"
        role="img"
      >
        <VDeskSvgDefs idPrefix={uid} />
        <VDeskEyePaths idPrefix={uid} animateMode={mode} />
      </svg>
    </div>
  );
};
