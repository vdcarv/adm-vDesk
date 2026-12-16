import React, { useId } from 'react';

interface IconMarkProps {
  size?: number;
  className?: string;
}

/**
 * Exact 3D intertwined jade eye-ribbon geometry matching the vDesk emblem:
 * - Outer sweeping arch forms the sharp eye silhouette and wraps around the inner infinity loop
 * - Inner upper wing tucks naturally underneath the foreground top arch at 180-deg symmetry
 * - Smooth Bezier tangents with zero step artifacts
 */
export const LEFT_EYE_RIBBON_D =
  'M 36 256 C 102 344 178 382 256 382 C 324 382 368 328 368 256 C 368 188 320 144 256 144 L 222 164 C 162 168 96 196 36 256 Z ' +
  'M 96 256 C 142 302 198 326 256 326 A 70 70 0 0 0 256 186 C 202 186 146 210 96 256 Z';

interface VDeskEyePathsProps {
  idPrefix: string;
  transform?: string;
  animateMode?: 'none' | 'entrance' | 'loop' | 'remote-alert' | 'remote-resting';
}

export const VDeskEyePaths: React.FC<VDeskEyePathsProps> = ({
  idPrefix,
  transform,
  animateMode = 'none',
}) => {
  const isSplashAnimated = animateMode === 'entrance' || animateMode === 'loop';
  const showSpecular = isSplashAnimated || animateMode === 'remote-alert';

  const lidClass =
    animateMode === 'loop'
      ? 'vdesk-splash-eye-loop'
      : animateMode === 'entrance'
        ? 'vdesk-splash-eye-entrance'
        : animateMode === 'remote-alert'
          ? 'vdesk-remote-eye'
          : undefined;
  const flexAClass =
    animateMode === 'loop'
      ? 'vdesk-splash-flex-a-loop'
      : animateMode === 'entrance'
        ? 'vdesk-splash-flex-a'
        : animateMode === 'remote-alert'
          ? 'vdesk-remote-flex-a'
          : undefined;
  const flexBClass =
    animateMode === 'loop'
      ? 'vdesk-splash-flex-b-loop'
      : animateMode === 'entrance'
        ? 'vdesk-splash-flex-b'
        : animateMode === 'remote-alert'
          ? 'vdesk-remote-flex-b'
          : undefined;

  const bloomClass =
    animateMode === 'remote-alert'
      ? 'vdesk-remote-bloom'
      : animateMode === 'remote-resting'
        ? 'vdesk-remote-rest-bloom'
        : isSplashAnimated
          ? 'vdesk-splash-bloom'
          : undefined;

  const dotClass =
    animateMode === 'remote-alert'
      ? 'vdesk-remote-dot'
      : animateMode === 'remote-resting'
        ? 'vdesk-remote-rest-dot'
        : isSplashAnimated
          ? 'vdesk-splash-dot'
          : undefined;

  const specularClass =
    animateMode === 'remote-alert' ? 'vdesk-remote-specular' : 'vdesk-splash-specular';

  return (
    <g transform={transform}>
      <clipPath id={`${idPrefix}-bot-weave`}>
        <path d="M 0 256 L 512 256 L 512 512 L 0 512 Z" />
      </clipPath>

      {showSpecular && (
        <clipPath id={`${idPrefix}-ribbon-mask`}>
          <path d={LEFT_EYE_RIBBON_D} fillRule="evenodd" />
          <path d={LEFT_EYE_RIBBON_D} transform="rotate(180 256 256)" fillRule="evenodd" />
        </clipPath>
      )}

      {/* Faint jade radiation wave on remote connection alert */}
      {animateMode === 'remote-alert' && (
        <circle
          cx="256"
          cy="256"
          r="152"
          fill={`url(#${idPrefix}-glow)`}
          className="vdesk-remote-radiate"
        />
      )}

      {/* Animated eye contours + intertwined ribbons */}
      <g className={lidClass}>
        {/* Base layer: Left ribbon */}
        <g className={flexAClass}>
          <path
            d={LEFT_EYE_RIBBON_D}
            fill={`url(#${idPrefix}-rib-a)`}
            fillRule="evenodd"
          />
          <path
            d={LEFT_EYE_RIBBON_D}
            fill="none"
            stroke="#84FBC0"
            strokeOpacity="0.22"
            strokeWidth="1.5"
            fillRule="evenodd"
          />
        </g>

        {/* Soft occlusion shadow cast underneath Right ribbon where it crosses over Left wing on top half */}
        <g className={flexBClass}>
          <path
            d={LEFT_EYE_RIBBON_D}
            transform="rotate(180 256 256)"
            fill="none"
            stroke="#010E07"
            strokeOpacity="0.65"
            strokeWidth="18"
            filter={`url(#${idPrefix}-soft-shadow)`}
            clipPath={`url(#${idPrefix}-top-weave)`}
          />
          <path
            d={LEFT_EYE_RIBBON_D}
            transform="rotate(180 256 256)"
            fill={`url(#${idPrefix}-rib-b)`}
            fillRule="evenodd"
          />
          <path
            d={LEFT_EYE_RIBBON_D}
            transform="rotate(180 256 256)"
            fill="none"
            stroke="#9BFFD0"
            strokeOpacity="0.28"
            strokeWidth="1.6"
            fillRule="evenodd"
          />
        </g>

        {/* Bottom weave: Left ribbon crosses cleanly back OVER Right ribbon with realistic 3D shadow */}
        <g clipPath={`url(#${idPrefix}-bot-weave)`} className={flexAClass}>
          <path
            d={LEFT_EYE_RIBBON_D}
            fill="none"
            stroke="#010E07"
            strokeOpacity="0.65"
            strokeWidth="18"
            filter={`url(#${idPrefix}-soft-shadow)`}
          />
          <path
            d={LEFT_EYE_RIBBON_D}
            fill={`url(#${idPrefix}-rib-a)`}
            fillRule="evenodd"
          />
          <path
            d={LEFT_EYE_RIBBON_D}
            fill="none"
            stroke="#9BFFD0"
            strokeOpacity="0.26"
            strokeWidth="1.5"
            fillRule="evenodd"
          />
        </g>

        {showSpecular && (
          <g clipPath={`url(#${idPrefix}-ribbon-mask)`}>
            <g className={specularClass}>
              <rect
                x="160"
                y="70"
                width="120"
                height="380"
                transform="skewX(-22)"
                fill={`url(#${idPrefix}-spec-sheen)`}
              />
            </g>
          </g>
        )}
      </g>

      {/* Center glowing jade point */}
      <circle
        cx="256"
        cy="256"
        r="68"
        fill={`url(#${idPrefix}-glow)`}
        className={bloomClass}
      />
      <circle
        cx="256"
        cy="256"
        r="24"
        fill={`url(#${idPrefix}-inner-halo)`}
        className={bloomClass}
      />
      <circle
        cx="256"
        cy="256"
        r="11.5"
        fill={`url(#${idPrefix}-pupil)`}
        className={dotClass}
      />
    </g>
  );
};

export const VDeskSvgDefs: React.FC<{ idPrefix: string }> = ({ idPrefix }) => (
  <defs>
    <clipPath id={`${idPrefix}-top-weave`}>
      <path d="M 0 0 L 512 0 L 512 256 L 0 256 Z" />
    </clipPath>

    <filter id={`${idPrefix}-soft-shadow`} x="-15%" y="-15%" width="130%" height="130%">
      <feGaussianBlur stdDeviation="5" />
    </filter>

    <linearGradient id={`${idPrefix}-sq`} x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stopColor="#181C24" />
      <stop offset="100%" stopColor="#0E1117" />
    </linearGradient>

    <linearGradient id={`${idPrefix}-rib-a`} x1="8%" y1="22%" x2="88%" y2="82%">
      <stop offset="0%" stopColor="#09562F" />
      <stop offset="28%" stopColor="#129E52" />
      <stop offset="60%" stopColor="#2BE37A" />
      <stop offset="86%" stopColor="#0E7C42" />
      <stop offset="100%" stopColor="#074424" />
    </linearGradient>

    <linearGradient id={`${idPrefix}-rib-b`} x1="92%" y1="78%" x2="12%" y2="18%">
      <stop offset="0%" stopColor="#074424" />
      <stop offset="25%" stopColor="#0F8245" />
      <stop offset="56%" stopColor="#35F087" />
      <stop offset="82%" stopColor="#16B55D" />
      <stop offset="100%" stopColor="#0A5E32" />
    </linearGradient>

    <linearGradient id={`${idPrefix}-spec-sheen`} x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stopColor="#D6FFEA" stopOpacity="0" />
      <stop offset="45%" stopColor="#D6FFEA" stopOpacity="0.34" />
      <stop offset="55%" stopColor="#FFFFFF" stopOpacity="0.46" />
      <stop offset="100%" stopColor="#D6FFEA" stopOpacity="0" />
    </linearGradient>

    <radialGradient id={`${idPrefix}-glow`} cx="50%" cy="50%" r="50%">
      <stop offset="0%" stopColor="#1CFF89" stopOpacity="0.62" />
      <stop offset="42%" stopColor="#0CD468" stopOpacity="0.24" />
      <stop offset="100%" stopColor="#043D1D" stopOpacity="0" />
    </radialGradient>

    <radialGradient id={`${idPrefix}-inner-halo`} cx="50%" cy="50%" r="50%">
      <stop offset="0%" stopColor="#6BFFB4" stopOpacity="0.88" />
      <stop offset="55%" stopColor="#12DE72" stopOpacity="0.35" />
      <stop offset="100%" stopColor="#12DE72" stopOpacity="0" />
    </radialGradient>

    <radialGradient id={`${idPrefix}-pupil`} cx="44%" cy="40%" r="60%">
      <stop offset="0%" stopColor="#F0FFF7" />
      <stop offset="45%" stopColor="#6BFFB2" />
      <stop offset="100%" stopColor="#09B858" />
    </radialGradient>

    <linearGradient id={`${idPrefix}-v-text`} x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stopColor="#4ADE80" />
      <stop offset="55%" stopColor="#10B981" />
      <stop offset="100%" stopColor="#059669" />
    </linearGradient>
  </defs>
);

export const VDeskIconMark: React.FC<IconMarkProps> = ({ size = 40, className = '' }) => {
  const uid = useId().replace(/:/g, '');
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      width={size}
      height={size}
      className={className}
      aria-label="vDesk"
      role="img"
    >
      <VDeskSvgDefs idPrefix={uid} />
      <rect
        x="8"
        y="8"
        width="496"
        height="496"
        rx="112"
        fill={`url(#${uid}-sq)`}
        stroke="#272C37"
        strokeWidth="8"
      />
      <VDeskEyePaths idPrefix={uid} transform="translate(36, 36) scale(0.86)" />
    </svg>
  );
};

interface HorizontalLogoProps {
  variant?: 'dark' | 'light';
  height?: number;
  className?: string;
}

export const VDeskHorizontalLogo: React.FC<HorizontalLogoProps> = ({
  height = 36,
  className = '',
}) => {
  const uid = useId().replace(/:/g, '');
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 520 156"
      height={height}
      className={className}
      aria-label="vDesk Acesso Remoto"
      role="img"
    >
      <VDeskSvgDefs idPrefix={uid} />
      <g transform="translate(4, 12) scale(0.26)">
        <VDeskEyePaths idPrefix={uid} />
      </g>
      <text
        x="154"
        y="92"
        fontFamily="'Plus Jakarta Sans', system-ui, sans-serif"
        fontWeight="800"
        fontSize="74"
        letterSpacing="-1.5"
      >
        <tspan fill={`url(#${uid}-v-text)`}>v</tspan>
        <tspan fill="#F4F5F7">Desk</tspan>
      </text>
      <text
        x="157"
        y="124"
        fontFamily="'Plus Jakarta Sans', system-ui, sans-serif"
        fontWeight="600"
        fontSize="19"
        letterSpacing="4.2"
        fill="#9CA3AF"
      >
        ACESSO REMOTO
      </text>
    </svg>
  );
};
