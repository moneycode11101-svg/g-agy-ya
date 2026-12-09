import React from 'react';
import { Cpu } from 'lucide-react';
import { BUILTIN_PLUGIN_IDS } from '../../kernel/client';

export interface ProviderIconProps {
  adapterId: string;
  size?: number;
  className?: string;
  style?: React.CSSProperties;
  title?: string;
}

/**
 * Monochrome brand-inspired icons for Antigravity (Gemini), Claude, and Codex (OpenAI).
 * Uses `currentColor` so the Token Band stays restrained and theme-adaptive.
 */
export const ProviderIcon: React.FC<ProviderIconProps> = ({
  adapterId,
  size = 14,
  className,
  style,
  title,
}) => {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    className: className ? `shrink-0 ${className}` : 'shrink-0',
    style,
    'aria-hidden': title ? undefined : true,
    role: title ? 'img' : undefined,
    'aria-label': title,
  } as const;

  if (adapterId === BUILTIN_PLUGIN_IDS.AGENT_AGY) {
    // 4-point Gemini / Antigravity star
    return (
      <svg {...common}>
        {title && <title>{title}</title>}
        <path
          d="M12 2.25C12.8 7.55 16.45 11.2 21.75 12C16.45 12.8 12.8 16.45 12 21.75C11.2 16.45 7.55 12.8 2.25 12C7.55 11.2 11.2 7.55 12 2.25Z"
          fill="currentColor"
        />
      </svg>
    );
  }

  if (adapterId === BUILTIN_PLUGIN_IDS.AGENT_CLAUDE) {
    // Claude / Anthropic starburst
    return (
      <svg {...common} stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
        {title && <title>{title}</title>}
        <line x1="12" y1="2.75" x2="12" y2="21.25" />
        <line x1="2.75" y1="12" x2="21.25" y2="12" />
        <line x1="5.46" y1="5.46" x2="18.54" y2="18.54" />
        <line x1="18.54" y1="5.46" x2="5.46" y2="18.54" />
      </svg>
    );
  }

  if (adapterId === BUILTIN_PLUGIN_IDS.AGENT_CODEX) {
    // OpenAI / Codex geometric hex blossom
    return (
      <svg {...common} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {title && <title>{title}</title>}
        <path d="M12 3.2L19.6 7.6V16.4L12 20.8L4.4 16.4V7.6L12 3.2Z" />
        <path d="M12 8.2L15.3 10.1V13.9L12 15.8L8.7 13.9V10.1L12 8.2Z" />
        <line x1="12" y1="3.2" x2="12" y2="8.2" />
        <line x1="19.6" y1="7.6" x2="15.3" y2="10.1" />
        <line x1="19.6" y1="16.4" x2="15.3" y2="13.9" />
        <line x1="12" y1="20.8" x2="12" y2="15.8" />
        <line x1="4.4" y1="16.4" x2="8.7" y2="13.9" />
        <line x1="4.4" y1="7.6" x2="8.7" y2="10.1" />
      </svg>
    );
  }

  return <Cpu size={size} className={className ? `shrink-0 ${className}` : 'shrink-0'} style={style} />;
};
